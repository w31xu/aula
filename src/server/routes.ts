import type { createRuntime } from '../actor/runtime.ts';
import type { AgentDetails, AgentSummary, RemovedAgent } from '../protocol.ts';
import { holds } from './holds.ts';
import { HttpError, type HttpRequest, text } from './http.ts';
import { type createRegistry, sessionDetails } from './registry.ts';
import { requests } from './requests.ts';
import { turnRoute } from './turns.ts';
import type { createWaiters } from './wait.ts';

type Registry = ReturnType<typeof createRegistry>;
type Runtime = ReturnType<typeof createRuntime>;

function management(registry: Registry) {
  const active = new Map<string, Promise<unknown>>();
  function admit(id: string) {
    registry.agents.get(id);
    if (active.has(id)) {
      throw new HttpError(409, 'Agent busy');
    }
  }
  async function manage<T>(id: string, change: () => Promise<T>) {
    admit(id);
    const result = change();
    active.set(id, result);
    try {
      return await result;
    } finally {
      active.delete(id);
    }
  }
  return { admit, manage, drain: () => Promise.allSettled(active.values()) };
}

async function reset(registry: Registry, runtime: Runtime, id: string, session: string) {
  if (runtime.inspect(id).outstanding) {
    throw new HttpError(409, 'Outstanding collaboration results');
  }
  if (registry.bindings.read(id).sessionId !== session) {
    throw new HttpError(409, 'Session changed');
  }
  if (!Object.hasOwn(registry.behaviors, runtime.inspect(id).behaviorKey)) {
    throw new HttpError(409, 'Missing behavior factory');
  }
  await registry.bindings.replaceSession(runtime, id);
}

function requireEmpty(runtime: Runtime, id: string) {
  const { occupancy, outstanding } = runtime.inspect(id);
  if (occupancy + outstanding > 0) {
    throw new HttpError(409, 'Mailbox must be empty');
  }
}

function lifecycle(registry: Registry, runtime: Runtime) {
  const { agents, bindings } = registry;
  function inspect(id: string): AgentDetails {
    const agent = agents.get(id);
    const { botId: _, ...definition } = agent;
    const { status, reason, occupancy, outstanding, limit } = runtime.inspect(id);
    const { sessionId, reference } = bindings.read(id);
    return {
      ...definition,
      occupancy,
      outstanding,
      limit,
      ...registry.links.details(agent),
      status,
      reason,
      ...sessionDetails(agent.backend, sessionId, reference),
    };
  }
  async function change(id: string, action: string, body: HttpRequest['body']) {
    switch (action) {
      case 'link':
        registry.links.change(agents.get(id), text(body.botId));
        break;
      case 'unlink':
        if (runtime.inspect(id).occupancy) {
          throw new HttpError(409, 'Worker has open requests');
        }
        registry.links.change(agents.get(id), null);
        break;
      case 'remove':
        requireEmpty(runtime, id);
        await registry.retire(runtime, id);
        return { id } satisfies RemovedAgent;
      case 'start':
        if (runtime.inspect(id).status !== 'enabled') {
          runtime.start(id);
        }
        break;
      case 'stop':
        await runtime.stop(id);
        break;
      case 'reset':
        await reset(registry, runtime, id, text(body.expectedSessionId));
        break;
      default:
        throw new HttpError(404, 'Unknown route');
    }
    return inspect(id);
  }
  return { inspect, change };
}

export function routes(
  registry: Registry,
  runtime: Runtime,
  waiters: ReturnType<typeof createWaiters>,
) {
  const { admit, manage, drain } = management(registry);
  const { inspect, change } = lifecycle(registry, runtime);
  const request = requests(
    runtime,
    waiters,
    (id) => {
      admit(id);
      if (registry.agents.get(id).role === 'worker') {
        throw new HttpError(403, 'Workers only accept requests from their linked bot');
      }
    },
    (id) => registry.agents.get(id).name,
  );
  const send = turnRoute(registry, runtime, admit);
  const diagnose = holds(runtime, registry.agents, manage);
  function route(input: HttpRequest) {
    if (input.turn !== undefined) {
      return send(input, input.turn);
    }
    const resource = input.url.pathname.split('/')[1];
    if (resource === 'holds') {
      return diagnose(input);
    }
    if (resource === 'requests') {
      return request(input);
    }
    return agentRoute(input);
  }
  function agentRoute(input: HttpRequest) {
    const {
      method,
      url: { pathname: path },
      body,
    } = input;
    if (method === 'POST' && path === '/agents') {
      return inspect(registry.create(runtime, body));
    }
    if (method === 'GET' && path === '/agents') {
      return registry.agents.list().map(({ id, name, role, backend }): AgentSummary => {
        const { status, reason } = runtime.inspect(id);
        return { id, name, role, backend, status, reason };
      });
    }
    const match = /^\/agents\/([^/]+)(?:\/(stop|start|reset|link|unlink))?$/u.exec(path);
    if (!match) {
      throw new HttpError(404, 'Unknown route');
    }
    const actorId = text(match[1]);
    const action = match[2];
    return byId(actorId, action, input);
  }
  function byId(id: string, action: string | undefined, { method, body }: HttpRequest) {
    if (method === 'GET' && action === undefined) {
      return inspect(id);
    }
    if (method === 'DELETE' && action === undefined) {
      return manage(id, () => change(id, 'remove', body));
    }
    if (method === 'POST' && action !== undefined) {
      return manage(id, () => change(id, action, body));
    }
    throw new HttpError(404, 'Unknown route');
  }
  return { route, drain };
}
