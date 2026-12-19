import type { createRuntime } from '../actor/runtime.ts';
import type { RecentRequest, RequestResult, RequestState } from '../protocol.ts';
import { isValidRequestId } from '../request-id.ts';
import { HttpError, type HttpRequest, type Input, text } from './http.ts';

type Runtime = ReturnType<typeof createRuntime>;
type Request = NonNullable<ReturnType<Runtime['request']>>;

function state(runtime: Runtime, request: Request): RequestState {
  const { status, message } = request;
  if (status === 'completed' || status === 'discarded') {
    return { status };
  }
  const actor = runtime.inspect(message.receiver.id);
  const { head, isRunning } = actor;
  if (!head) {
    throw new Error('Missing mailbox head');
  }
  if (isRunning && head.id === message.id) {
    return { status: 'running' };
  }
  const isHeld = !isRunning && head.status !== 'pending';
  const reason = actor.reason ?? (isHeld ? 'unknown_outcome' : actor.status);
  if (actor.status !== 'enabled' || isHeld) {
    return {
      status: 'blocked',
      head,
      reason,
    };
  }
  return { status: 'pending' };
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
  try {
    return runtime.send(requestId, { receiver, content });
  } catch (error) {
    if (error instanceof Error && error.message === 'Invalid message content') {
      throw new HttpError(400, error.message, { cause: error });
    }
    if (
      error instanceof Error &&
      ['Mailbox is full', 'Mailbox is disabled', 'Operation conflict'].includes(error.message)
    ) {
      throw new HttpError(409, error.message, { cause: error });
    }
    throw error;
  }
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
export function requests(runtime: Runtime, admit: (id: string) => void) {
  function show(requestId: string): RequestResult {
    const request = runtime.request(requestId);
    if (!request) {
      throw new HttpError(404, 'Unknown request');
    }
    return { requestId, ...request, ...state(runtime, request) };
  }
  return ({ method, url, body }: HttpRequest) => {
    if (method === 'POST' && url.pathname === '/requests') {
      return submit(runtime, admit, body);
    }
    if (method !== 'GET') {
      throw new HttpError(404, 'Unknown route');
    }
    if (url.pathname !== '/requests') {
      return show(decode(url.pathname.slice('/requests/'.length)));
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
