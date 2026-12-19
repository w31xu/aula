import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { createRuntime } from '../actor/runtime.ts';
import type { BehaviorFactory } from '../actor/types.ts';
import { createAgyBackend } from '../agent/backends/agy.ts';
import { createCodexBackend } from '../agent/backends/codex.ts';
import { createPiBackend } from '../agent/backends/pi.ts';
import type { Options } from '../agent/backends/process.ts';
import { createAgentBehavior } from '../agent/behavior.ts';
import { createBindings } from '../agent/bindings.ts';
import type { AgentBackend } from '../agent/types.ts';
import {
  type BackendName,
  backendPermissions,
  type loadConfig,
  resolveAgentConfig,
} from '../config.ts';
import { HttpError, type Input, text } from './http.ts';
import { createLinks } from './links.ts';
import { createTurns } from './turns.ts';
import { initializeBot, readSoul } from './workspace.ts';

type Settings = Pick<ReturnType<typeof loadConfig>, 'paths' | 'values'>;
type Definition = ReturnType<typeof resolveAgentConfig>;
type Runtime = ReturnType<typeof createRuntime>;
type Adapter = (options: Options) => AgentBackend;

const AGENT_BEHAVIOR_KEY = 'agent-v1';
const ADAPTERS: ReadonlyMap<string, Adapter> = new Map(
  Object.entries({
    codex: createCodexBackend,
    pi: createPiBackend,
    agy: createAgyBackend,
  } satisfies Record<BackendName, Adapter>),
);

export function sessionDetails(backend: string, sessionId: string, reference: string | null) {
  // Some adapters store private paths in their references.
  return {
    sessionId,
    backendSessionBound: reference !== null,
    ...(backend === 'codex' && reference !== null ? { backendSessionId: reference } : {}),
  };
}

function records(db: DatabaseSync, { paths, values }: Settings) {
  db.exec(`CREATE TABLE IF NOT EXISTS agents (
    creation_id TEXT PRIMARY KEY, name TEXT NOT NULL, definition TEXT NOT NULL,
    actor_id TEXT UNIQUE, bot_id TEXT, stage TEXT NOT NULL CHECK(stage IN ('creating','active','removing','retired'))
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS current_name ON agents(name) WHERE stage!='retired';`);
  function get(id: string) {
    const row = db
      .prepare("SELECT name, definition, bot_id FROM agents WHERE actor_id=? AND stage='active'")
      .get(id);
    if (!row) {
      throw new HttpError(404, 'Unknown agent');
    }
    const definition = JSON.parse(String(row.definition)) as Definition;
    const workspace =
      definition.role === 'bot' ? join(paths.home, 'bots', id) : definition.workspace;
    const permissions = backendPermissions(values, definition.backend);
    return {
      ...definition,
      id,
      permissions,
      canDelegate: definition.role === 'bot' && (permissions === 'full' || permissions === 'bash'),
      name: String(row.name),
      workspace,
      botId: row.bot_id === null ? null : String(row.bot_id),
    };
  }
  function reserve(name: string, definition: Definition, botId: string | null) {
    const key = randomUUID();
    const insert = db.prepare(
      "INSERT INTO agents (creation_id,name,definition,bot_id,stage) VALUES (?,?,?,?,'creating') ON CONFLICT DO NOTHING",
    );
    if (!insert.run(key, name, JSON.stringify(definition), botId).changes) {
      throw new HttpError(409, 'Name already in use');
    }
    return key;
  }
  return {
    get,
    reserve,
    role(key: string) {
      const row = db.prepare('SELECT definition FROM agents WHERE creation_id=?').get(key);
      return (JSON.parse(String(row?.definition)) as Definition).role;
    },
    publish: (key: string, id: string) =>
      db.prepare("UPDATE agents SET actor_id=?, stage='active' WHERE creation_id=?").run(id, key),
    list: () =>
      db
        .prepare("SELECT actor_id FROM agents WHERE stage='active' ORDER BY name")
        .all()
        .map((row) => get(String(row.actor_id))),
    removing: () => db.prepare("SELECT actor_id FROM agents WHERE stage='removing'").all(),
    stage: (id: string, stage: 'removing' | 'retired') =>
      db.prepare('UPDATE agents SET stage=? WHERE actor_id=?').run(stage, id),
    creating: () => db.prepare("SELECT creation_id FROM agents WHERE stage='creating'").all(),
  };
}

function agentFactory(
  agents: ReturnType<typeof records>,
  bindings: ReturnType<typeof createBindings>,
  getRuntime: () => Runtime | undefined,
  turns: ReturnType<typeof createTurns>,
): BehaviorFactory {
  return (self) => {
    const runtime = getRuntime();
    if (!runtime) {
      throw new Error('Runtime not initialized');
    }
    const guard = runtime.guardStorage;
    const get = guard(agents.get, (id) => [id]);
    const agent = get(self.id);
    const { backend, model, workspace, permissions } = agent;
    const instructions = agent.role === 'worker' ? agent.instructions : '';
    const adapter = ADAPTERS.get(backend);
    if (!adapter) {
      throw new Error('Unknown backend');
    }
    const behavior = createAgentBehavior({
      canDefer: agent.role === 'bot',
      instructions,
      backend: {
        run(input) {
          // Report a binding failure before asynchronous provider cleanup can yield.
          const source = (): [string, string] => [self.id, input.message.id];
          const store = { read: guard(bindings.read, source), bind: guard(bindings.bind, source) };
          const prompt =
            agent.role === 'bot'
              ? guard(bindings.instructions, source)(self.id, () => readSoul(workspace))
              : instructions;
          return adapter({ model, workspace, bindings: store, permissions }).run({
            ...input,
            ...turns.input(self.id),
            agentName: agent.name,
            instructions: prompt,
          });
        },
      },
    })(self);
    return turns.wrap(behavior, agent.canDelegate);
  };
}

export function createRegistry(
  db: DatabaseSync,
  { values, paths }: Settings,
  getRuntime: () => Runtime | undefined,
) {
  const agents = records(db, { paths, values });
  const links = createLinks(db, agents.get);
  const bindings = createBindings(db);
  const turns = createTurns(paths.home);
  const behaviors = { [AGENT_BEHAVIOR_KEY]: agentFactory(agents, bindings, getRuntime, turns) };
  function publish(runtime: Runtime, key: string) {
    const { id } = runtime.spawn(key, AGENT_BEHAVIOR_KEY);
    if (agents.role(key) === 'bot') {
      initializeBot(paths.home, id);
    }
    bindings.provision(id);
    agents.publish(key, id);
    return id;
  }
  async function retire(runtime: Runtime, id: string) {
    agents.stage(id, 'removing');
    await runtime.stop(id);
    links.clear(id);
    agents.stage(id, 'retired');
  }
  async function recover(runtime: Runtime) {
    for (const row of agents.removing()) {
      await retire(runtime, String(row.actor_id));
    }
    for (const row of agents.creating()) {
      publish(runtime, String(row.creation_id));
    }
    for (const agent of agents.list()) {
      bindings.read(agent.id);
      runtime.inspect(agent.id);
    }
  }
  function create(runtime: Runtime, body: Input) {
    const { name, backend, workspace, instructions, description } = body;
    const options = {
      role: text(body.role),
      description,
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
    return publish(
      runtime,
      agents.reserve(
        text(name),
        config,
        body.botId === undefined ? null : links.target(config.role, body.botId),
      ),
    );
  }
  return { turns, behaviors, recover, retire, create, agents, bindings, links };
}
