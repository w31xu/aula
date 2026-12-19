import type { createRuntime } from '../actor/runtime.ts';
import type { RecentRequest, RequestResult, RequestState } from '../protocol.ts';
import { isValidRequestId } from '../request-id.ts';
import { HttpError, type HttpRequest, type Input, text } from './http.ts';
import type { createWaiters } from './wait.ts';

type Runtime = ReturnType<typeof createRuntime>;
type Request = NonNullable<ReturnType<Runtime['request']>>;

type Work = ReturnType<Runtime['dependencies']>[number];

function progress(runtime: Runtime, work: Work) {
  if (work.status === 'deferred') {
    return { status: 'deferred', children: runtime.dependencies(work.id) } as const;
  }
  const actor = runtime.mailbox(work.actorId);
  const { head, isRunning } = actor;
  if (isRunning && head?.status === 'processing' && head.id === work.id) {
    return { status: 'running' } as const;
  }
  const isHeld = head !== undefined && !isRunning && head.status !== 'pending';
  if (actor.status === 'enabled' && !isHeld) {
    return { status: 'pending' } as const;
  }
  const reason = actor.reason ?? (isHeld ? 'unknown_outcome' : actor.status);
  return { status: 'blocked', head: head ?? work, reason, blocker: work.actorId } as const;
}

function state(runtime: Runtime, request: Request, nameOf: (id: string) => string): RequestState {
  const { status, message, revision, attempt } = request;
  if (status === 'completed' || status === 'discarded') {
    return { status };
  }
  const todo: Work[] = [
    { actorId: message.receiver.id, id: message.id, status, revision, attempt },
  ];
  let blocked: Extract<ReturnType<typeof progress>, { status: 'blocked' }> | undefined;
  let hasPending = false;
  for (const work of todo) {
    const step = progress(runtime, work);
    switch (step.status) {
      case 'running':
        return step;
      case 'blocked':
        blocked ??= step;
        break;
      case 'pending':
        hasPending = true;
        break;
      case 'deferred':
        todo.push(...step.children);
        break;
    }
  }
  if (hasPending) {
    return { status: 'pending' };
  }
  if (!blocked) {
    throw new Error('Missing request dependency');
  }
  return { ...blocked, blockerName: nameOf(blocked.blocker) };
}

function submit(runtime: Runtime, admit: (id: string) => void, body: Input) {
  const requestId = body.requestId;
  if (typeof requestId !== 'string' || !isValidRequestId(requestId)) {
    throw new HttpError(400, 'Invalid request ID');
  }
  const receiver = { id: text(body.agentId) };
  const content = text(body.content);
  if (!runtime.request(requestId)) {
    admit(receiver.id);
  }
  return runtime.send(requestId, { receiver, content });
}

function decode(id: string) {
  try {
    const value = decodeURIComponent(id);
    if (isValidRequestId(value)) {
      return value;
    }
  } catch (cause) {
    throw new HttpError(400, 'Invalid request ID', { cause });
  }
  throw new HttpError(400, 'Invalid request ID');
}
export function requests(
  runtime: Runtime,
  waiters: ReturnType<typeof createWaiters>,
  admit: (id: string) => void,
  nameOf: (id: string) => string,
) {
  function show(requestId: string): RequestResult {
    const request = runtime.request(requestId);
    if (!request) {
      throw new HttpError(404, 'Unknown request');
    }

    return {
      requestId,
      message: request.message,
      reply: request.reply,
      ...state(runtime, request, nameOf),
    };
  }
  return ({ method, url, body, signal }: HttpRequest) => {
    if (method === 'POST' && url.pathname === '/requests') {
      return submit(runtime, admit, body);
    }
    if (method !== 'GET') {
      throw new HttpError(404, 'Unknown route');
    }
    if (url.pathname !== '/requests') {
      const id = decode(url.pathname.slice('/requests/'.length));
      return url.searchParams.has('wait') ? waiters.wait(() => show(id), signal) : show(id);
    }
    const { agentId, limit } = query(url);
    return runtime.recent(agentId, limit).map((requestId): RecentRequest => {
      const { message, status } = show(requestId);
      return { requestId, createdAt: message.createdAt, status };
    });
  };
}

function query(url: URL) {
  const agentId = text(url.searchParams.get('agentId'));
  const limit = Number(url.searchParams.get('limit') ?? 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new HttpError(400, 'Invalid limit');
  }
  return { agentId, limit };
}
