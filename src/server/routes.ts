import type { createRuntime } from '../actor/runtime.ts';
import type { AgentDetails, AgentSummary, RemovedAgent } from '../protocol.ts';
import { holds } from './holds.ts';
import { HttpError, type HttpRequest, text } from './http.ts';
import type { createRegistry } from './registry.ts';
import { requests } from './requests.ts';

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

function lifecycle(registry: Registry, runtime: Runtime) {
  const { agents, bindings } = registry;
  function inspect(id: string): AgentDetails {
    const agent = agents.get(id);
    const { status, reason } = runtime.inspect(id);
    return { ...agent, status, reason, sessionId: bindings.read(id).sessionId };
  }
  async function reset(id: string, session: string) {
    if (bindings.read(id).sessionId !== session) {
      throw new HttpError(409, 'Session changed');
    }
    try {
      await bindings.replaceSession(runtime, id);
    } catch (cause) {
      if (
        cause instanceof Error &&
        cause.message === 'Cannot replace session with unresolved work'
      ) {
        throw new HttpError(409, cause.message, { cause });
      }
      throw cause;
    }
  }
  async function change(id: string, action: string, body: HttpRequest['body']) {
    switch (action) {
      case 'remove':
        if (runtime.inspect(id).occupancy) {
          throw new HttpError(409, 'Mailbox must be empty');
        }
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
        await reset(id, text(body.expectedSessionId));
        break;
      default:
        throw new HttpError(404, 'Unknown route');
    }
    return inspect(id);
  }
  return { inspect, change };
}

export function routes(registry: Registry, runtime: Runtime) {
  const { admit, manage, drain } = management(registry);
  const { inspect, change } = lifecycle(registry, runtime);
  const request = requests(runtime, admit);
  const diagnose = holds(runtime, registry.agents, manage);
  function route(input: HttpRequest) {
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
      return registry.agents.list().map(({ id, name, backend }): AgentSummary => {
        const { status, reason } = runtime.inspect(id);
        return { id, name, backend, status, reason };
      });
    }
    const match = /^\/agents\/([^/]+)(?:\/(stop|start|reset))?$/u.exec(path);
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
