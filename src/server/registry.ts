import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { createRuntime } from '../actor/runtime.ts';
import type { BehaviorFactory } from '../actor/types.ts';
import { createAgyBackend } from '../agent/backends/agy.ts';
import { createCodexBackend } from '../agent/backends/codex.ts';
import { createPiBackend } from '../agent/backends/pi.ts';
import { createAgentBehavior } from '../agent/behavior.ts';
import { createBindings } from '../agent/bindings.ts';
import { type loadConfig, resolveAgentConfig } from '../config.ts';
import { HttpError, type HttpRequest, type Input, text } from './http.ts';
import { requests } from './requests.ts';

type Settings = ReturnType<typeof loadConfig>['values'];
type Definition = ReturnType<typeof resolveAgentConfig>;
type Runtime = ReturnType<typeof createRuntime>;
const KEY = 'agent-v1';
const ADAPTERS = new Map([
  ['codex', createCodexBackend],
  ['agy', createAgyBackend],
  ['pi', createPiBackend],
]);

function records(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS agents (
    creation_id TEXT PRIMARY KEY, name TEXT NOT NULL, definition TEXT NOT NULL,
    actor_id TEXT UNIQUE, stage TEXT NOT NULL CHECK(stage IN ('creating','active','removing','retired'))
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS current_name ON agents(name) WHERE stage!='retired';`);
  function get(id: string) {
    const row = db
      .prepare("SELECT name, definition FROM agents WHERE actor_id=? AND stage='active'")
      .get(id);
    if (!row) {
      throw new HttpError(404, 'Unknown agent');
    }
    return { id, name: String(row.name), ...(JSON.parse(String(row.definition)) as Definition) };
  }
  function reserve(name: string, definition: Definition) {
    const key = randomUUID();
    const insert = db.prepare(
      "INSERT INTO agents (creation_id,name,definition,stage) VALUES (?,?,?,'creating') ON CONFLICT DO NOTHING",
    );
    if (!insert.run(key, name, JSON.stringify(definition)).changes) {
      throw new HttpError(409, 'Name already in use');
    }
    return key;
  }
  return {
    get,
    reserve,
    publish: (key: string, id: string) =>
      db.prepare("UPDATE agents SET actor_id=?, stage='active' WHERE creation_id=?").run(id, key),
    list: () =>
      db
        .prepare("SELECT actor_id FROM agents WHERE stage='active' ORDER BY name")
        .all()
        .map((row) => get(String(row.actor_id))),
    creating: () => db.prepare("SELECT creation_id FROM agents WHERE stage='creating'").all(),
  };
}

export function createRegistry(db: DatabaseSync, values: Settings) {
  const agents = records(db);
  const bindings = createBindings(db);
  const factory: BehaviorFactory = (self) => {
    const { backend, model, workspace, instructions } = agents.get(self.id);
    const adapter = ADAPTERS.get(backend);
    if (!adapter) {
      throw new Error('Unknown backend');
    }
    return createAgentBehavior({ instructions, backend: adapter({ model, workspace, bindings }) })(
      self,
    );
  };
  function publish(runtime: Runtime, key: string) {
    const { id } = runtime.spawn(key, KEY);
    bindings.provision(id);
    agents.publish(key, id);
    return id;
  }
  function recover(runtime: Runtime) {
    for (const row of agents.creating()) {
      publish(runtime, String(row.creation_id));
    }
    for (const agent of agents.list()) {
      bindings.read(agent.id);
      runtime.inspect(agent.id);
    }
  }
  function create(runtime: Runtime, body: Input) {
    const { name, backend, workspace, instructions } = body;
    const options = {
      backend: text(backend),
      ...(workspace === undefined ? {} : { workspace: text(workspace) }),
    };
    if (instructions !== undefined && typeof instructions !== 'string') {
      throw new HttpError(400, 'Invalid instructions');
    }
    const config = resolveAgentConfig(values, {
      ...options,
      ...(instructions === undefined ? {} : { instructions }),
    });
    return publish(runtime, agents.reserve(text(name), config));
  }
  return { behaviors: { [KEY]: factory }, recover, create, agents, bindings };
}

export function routes(registry: ReturnType<typeof createRegistry>, runtime: Runtime) {
  const { agents, bindings } = registry;
  function inspect(id: string) {
    const agent = agents.get(id);
    const { status, reason } = runtime.inspect(id);
    return { ...agent, status, reason, sessionId: bindings.read(id).sessionId };
  }
  const request = requests(runtime, (id) => {
    agents.get(id);
  });
  return ({ method, url, body }: HttpRequest) => {
    if (url.pathname.split('/')[1] === 'requests') {
      return request({ method, url, body });
    }
    if (method + url.pathname === 'POST/agents') {
      return inspect(registry.create(runtime, body));
    }
    if (method + url.pathname === 'GET/agents') {
      return agents.list().map(({ id, name, backend }) => ({
        id,
        name,
        backend,
        status: runtime.inspect(id).status,
      }));
    }
    const match = /^\/agents\/([^/]+)$/u.exec(url.pathname);
    if (match && method === 'GET') {
      return inspect(text(match[1]));
    }
    throw new HttpError(404, 'Unknown route');
  };
}
