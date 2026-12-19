import type { createRuntime } from '../actor/runtime.ts';
import type { ActorContext, Behavior } from '../actor/types.ts';
import { isValidRequestId } from '../request-id.ts';
import { type Turn, turnHeader } from '../turn.ts';
import { HttpError, type HttpRequest, text } from './http.ts';
import type { createRegistry } from './registry.ts';

type Runtime = ReturnType<typeof createRuntime>;
type Caller = { context: ActorContext; turn: Turn; canDelegate: boolean };

export function createTurns(home: string, verified: ReadonlySet<string>) {
  const active = new Map<string, Caller>();
  function wrap(behavior: Behavior, agent: { role: string; backend: string }): Behavior {
    const canDelegate = agent.role === 'bot' && verified.has(agent.backend);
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
  function callerFor(header: string) {
    for (const caller of active.values()) {
      if (turnHeader(caller.turn) === header && caller.canDelegate) {
        return caller;
      }
    }
    throw new HttpError(403, 'Invalid turn context or collaboration unavailable');
  }
  return { wrap, input, callerFor };
}

export function turnRoute(
  registry: ReturnType<typeof createRegistry>,
  runtime: Runtime,
  admit: (id: string) => void,
) {
  return ({ method, url, body }: HttpRequest, header: string) => {
    const { turn, context } = registry.turns.callerFor(header);
    if (method === 'GET' && url.pathname === '/agents' && url.searchParams.has('name')) {
      const name = text(url.searchParams.get('name'));
      return registry.agents
        .list()
        .filter((agent) => agent.name === name)
        .map(({ id }) => ({ id, name }));
    }
    if (method !== 'POST' || url.pathname !== '/requests') {
      throw new HttpError(403, 'Only send is available during a turn');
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
      const target = registry.agents.get(id);
      if (target.role === 'worker' && target.botId !== turn.agentId) {
        throw new HttpError(403, 'Worker is not linked to this bot');
      }
    }
    return context.request(key, { receiver: { id }, content: text(body.content) });
  }
}
