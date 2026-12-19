import type { createRuntime } from '../actor/runtime.ts';
import type { RecentRequest, RequestResult, RequestState } from '../protocol.ts';
import { isValidRequestId } from '../request-id.ts';
import { HttpError, type HttpRequest, type Input, text } from './http.ts';
import type { createWaiters } from './wait.ts';

type Runtime = ReturnType<typeof createRuntime>;
type View = 'status' | 'detail';
type Work = ReturnType<Runtime['dependencies']>[number];

function progress(runtime: Runtime, work: Work) {
  if (work.status === 'deferred') {
    return { status: 'deferred' } as const;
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

function activeState(
  runtime: Runtime,
  root: Work,
  nameOf: (id: string) => string,
  view: View,
): RequestState {
  const todo = [root];
  let blocked: Extract<ReturnType<typeof progress>, { status: 'blocked' }> | undefined;
  const running = new Set<string>();
  let hasPending = false;
  for (const work of todo) {
    const step = progress(runtime, work);
    switch (step.status) {
      case 'running':
        if (view === 'status') {
          return step;
        }
        running.add(nameOf(work.actorId));
        todo.push(...runtime.dependencies(work.id));
        break;
      case 'blocked':
        blocked ??= step;
        break;
      case 'pending':
        hasPending = true;
        break;
      case 'deferred':
        todo.push(...runtime.dependencies(work.id));
        break;
    }
  }
  if (running.size > 0) {
    return { status: 'running', runningAgents: [...running].sort() };
  }
  if (hasPending) {
    return { status: 'pending' };
  }
  if (!blocked) {
    throw new Error('Missing request dependency');
  }
  return {
    ...blocked,
    blockerName: nameOf(blocked.blocker),
    queuedBehindHead: root.status === 'pending' && root.id !== blocked.head.id,
  };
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
  function show(requestId: string, view: View): RequestResult {
    const request = runtime.request(requestId);
    if (!request) {
      throw new HttpError(404, 'Unknown request');
    }

    const { status, message, reply, revision, attempt } = request;
    if (status === 'completed' || status === 'discarded') {
      return { requestId, message, reply, status };
    }
    const root = { actorId: message.receiver.id, id: message.id, status, revision, attempt };
    return { requestId, message, reply, ...activeState(runtime, root, nameOf, view) };
  }
  function lookup(url: URL, signal: AbortSignal) {
    const id = decode(url.pathname.slice('/requests/'.length));
    const after = url.searchParams.get('follow');
    if (after !== null) {
      return waiters.wait(() => show(id, 'detail'), signal, after);
    }
    return url.searchParams.has('wait')
      ? waiters.wait(() => show(id, 'status'), signal)
      : show(id, 'detail');
  }
  return ({ method, url, body, signal }: HttpRequest) => {
    if (method === 'POST' && url.pathname === '/requests') {
      return submit(runtime, admit, body);
    }
    if (method !== 'GET') {
      throw new HttpError(404, 'Unknown route');
    }
    if (url.pathname !== '/requests') {
      return lookup(url, signal);
    }
    const { agentId, limit } = query(url);
    return runtime.recent(agentId, limit).map((requestId): RecentRequest => {
      const { message, status } = show(requestId, 'status');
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
