import type { createRuntime } from '../actor/runtime.ts';
import type { ActorContext, Behavior } from '../actor/types.ts';
import { isValidRequestId } from '../request-id.ts';
import { type Turn, turnHeader } from '../turn.ts';
import { HttpError, type HttpRequest, text } from './http.ts';
import type { createRegistry } from './registry.ts';

type Runtime = ReturnType<typeof createRuntime>;
type Caller = { context: ActorContext; turn: Turn; canDelegate: boolean };

export function createTurns(home: string) {
  const active = new Map<string, Caller>();
  function wrap(behavior: Behavior, canDelegate: boolean): Behavior {
    return async (message, context) => {
      const agentId = context.self.id;
      const turn = { home, agentId, messageId: message.id, attempt: context.attempt };
      active.set(agentId, { context, turn, canDelegate });
      try {
        return await behavior(message, context);
      } finally {
        active.delete(agentId);
      }
    };
  }
  function input(id: string) {
    const caller = active.get(id);
    if (!caller) {
      throw new Error('Missing turn context');
    }
    return { turn: caller.turn, canDelegate: caller.canDelegate };
  }
  function validateTurn(header: string | undefined) {
    if (header === undefined) {
      return;
    }
    for (const caller of active.values()) {
      if (turnHeader(caller.turn) === header) {
        return caller;
      }
    }
    throw new HttpError(403, 'Invalid turn context');
  }
  return { wrap, input, validateTurn };
}

export function turnRoute(
  registry: ReturnType<typeof createRegistry>,
  runtime: Runtime,
  admit: (id: string) => void,
) {
  return ({ method, url, body }: HttpRequest, { turn, context, canDelegate }: Caller) => {
    if (!canDelegate || method !== 'POST' || url.pathname !== '/requests') {
      throw new HttpError(403, 'Operation unavailable during this turn');
    }
    return submit(turn, context, body);
  };
  function submit(turn: Turn, context: ActorContext, body: HttpRequest['body']) {
    const key = text(body.requestId);
    if (!isValidRequestId(key)) {
      throw new HttpError(400, 'Invalid request ID');
    }
    const id = text(body.agentId);
    if (!runtime.hasRequest(turn.messageId, key)) {
      admit(id);
      registry.links.requireAccess(turn.agentId, id);
    }
    return context.request(key, { receiver: { id }, content: text(body.content) });
  }
}
