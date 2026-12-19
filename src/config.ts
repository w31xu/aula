import { readFileSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse } from 'smol-toml';

const PERMISSION_MODES = {
  codex: ['restricted', 'workspace-write', 'full'],
  pi: ['restricted', 'bash', 'full'],
  agy: ['restricted', 'full'],
} as const;

export type BackendName = keyof typeof PERMISSION_MODES;
export type Permissions = (typeof PERMISSION_MODES)[BackendName][number];
export const BACKEND_NAMES = Object.freeze(Object.keys(PERMISSION_MODES));

type Backend = Readonly<{ model: string; permissions: Permissions }>;
const DEFAULT_PERMISSIONS = 'restricted';
type Sources = Record<string, 'file' | 'default'>;

export class ConfigError extends Error {
  override readonly name: string = 'ConfigError';
}

function fail(field: string, reason: string): never {
  throw new ConfigError(`${field}: ${reason}`);
}

function read(file: string): unknown {
  let data: string;
  try {
    data = readFileSync(file, 'utf8');
  } catch {
    return fail(file, 'Cannot read configuration');
  }
  try {
    return parse(data);
  } catch {
    return fail(file, 'Invalid TOML');
  }
}

function fields(value: unknown, path: string, keys: readonly string[]) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value instanceof Date
  ) {
    return fail(path, 'Expected an object');
  }
  if (Object.keys(value).some((key) => !keys.includes(key))) {
    return fail(path, `Unknown setting. Allowed keys: ${keys.join(', ')}`);
  }
  return value as Record<string, unknown>;
}

function parseBackend(value: unknown, name: BackendName, file: string, sources: Sources): Backend {
  const key = `backends.${name}`;
  const path = `${file}.${key}`;
  const { model, permissions } = fields(value, path, ['model', 'permissions']);
  if (typeof model !== 'string' || model.trim().length === 0 || model.includes('\0')) {
    return fail(`${path}.model`, 'Expected a nonblank model name');
  }
  sources[`${key}.model`] = 'file';
  sources[`${key}.permissions`] = permissions === undefined ? 'default' : 'file';
  return Object.freeze({ model, permissions: parsePermissions(name, permissions, path) });
}

function parsePermissions(name: BackendName, value: unknown, path: string): Permissions {
  if (value === undefined) {
    return DEFAULT_PERMISSIONS;
  }
  return (
    PERMISSION_MODES[name].find((mode) => mode === value) ??
    fail(`${path}.permissions`, `Allowed modes: ${PERMISSION_MODES[name].join(', ')}`)
  );
}

export function backendPermissions(
  values: ReturnType<typeof loadConfig>['values'],
  backend: string,
) {
  // A removed backend must never retain a previous grant.
  return values.backends[backend]?.permissions ?? DEFAULT_PERMISSIONS;
}

function directory(workspace: unknown, path: string) {
  if (typeof workspace !== 'string' || !isAbsolute(workspace) || workspace.includes('\0')) {
    return fail(path, 'Expected an absolute directory path');
  }
  try {
    if (statSync(workspace).isDirectory()) {
      return workspace;
    }
  } catch {
    return fail(path, 'Cannot access directory');
  }
  return fail(path, 'Expected a directory');
}

export function checkSocketPath(path: string) {
  if (Buffer.byteLength(path) > (platform() === 'darwin' ? 103 : 107)) {
    throw new ConfigError('Socket path too long. Choose a shorter --home path.');
  }
}

export function resolvePaths(homePath = join(homedir(), '.aula')) {
  const home = resolve(homePath);
  return Object.freeze({
    home,
    file: join(home, 'config.toml'),
    socket: join(home, 'aula.sock'),
    database: join(home, 'db', 'aula.db'),
  });
}

export function assertPrivateHome(home: string) {
  const info = statSync(home);
  if (!info.isDirectory()) {
    throw new ConfigError('Expected a directory for --home.');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new ConfigError('Installation must be private. Run chmod 700 on the home directory.');
  }
}

export function loadConfig(home?: string) {
  const paths = resolvePaths(home);
  const { file } = paths;
  const input = fields(read(file), file, ['backends', 'runtime']);
  const configured = fields(input.backends, `${file}.backends`, BACKEND_NAMES);
  const names = Object.keys(configured) as BackendName[];
  if (names.length === 0) {
    return fail(`${file}.backends`, 'Configure at least one backend');
  }
  const sources: Sources = {};
  const backends: Record<string, Backend> = {};
  for (const name of names) {
    backends[name] = parseBackend(configured[name], name, file, sources);
  }
  const runtime = fields(input.runtime ?? {}, `${file}.runtime`, [
    'concurrency',
    'handler_timeout_ms',
  ]);
  const { concurrency = 1 } = runtime;
  if (typeof concurrency !== 'number' || !Number.isSafeInteger(concurrency) || concurrency < 1) {
    return fail(`${file}.runtime.concurrency`, 'Expected a positive safe integer');
  }
  sources['runtime.concurrency'] = Object.hasOwn(runtime, 'concurrency') ? 'file' : 'default';
  const handlerTimeoutMs = runtime.handler_timeout_ms ?? 1_800_000;
  if (
    typeof handlerTimeoutMs !== 'number' ||
    !Number.isInteger(handlerTimeoutMs) ||
    handlerTimeoutMs < 1 ||
    handlerTimeoutMs > 2_147_483_647
  ) {
    return fail(`${file}.runtime.handler_timeout_ms`, 'Expected an integer from 1 to 2147483647');
  }
  sources['runtime.handler_timeout_ms'] = Object.hasOwn(runtime, 'handler_timeout_ms')
    ? 'file'
    : 'default';
  const values = Object.freeze({
    backends: Object.freeze(backends),
    concurrency,
    handlerTimeoutMs,
  });
  return Object.freeze({ values, sources: Object.freeze(sources), paths });
}

type AgentOptions = {
  role: string;
  backend: string;
  workspace?: string;
  instructions?: string;
  description?: unknown;
};

function publicDescription(value: unknown) {
  if (value === undefined) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    !value.isWellFormed() ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ||
    [...value].length > 200
  ) {
    return fail('description', 'Expected a single line of 1 to 200 characters without controls');
  }
  return value;
}

export function resolveAgentConfig(
  values: ReturnType<typeof loadConfig>['values'],
  options: AgentOptions,
) {
  const { backend, instructions = '' } = options;
  const configured =
    typeof backend === 'string' &&
    Object.hasOwn(values.backends, backend) &&
    values.backends[backend];
  if (!configured) {
    return fail('backend', 'Expected a configured backend');
  }
  if (typeof instructions !== 'string' || instructions.includes('\0')) {
    return fail('instructions', 'Expected text without null characters');
  }
  const description = publicDescription(options.description);
  if (options.role === 'bot') {
    if (options.workspace !== undefined) {
      return fail('bot', 'The bot workspace is created automatically');
    }
    if (options.instructions !== undefined) {
      return fail('bot', 'Use SOUL.md in the bot workspace');
    }
    return Object.freeze({ role: 'bot', backend, model: configured.model, description });
  }
  if (options.role !== 'worker') {
    return fail('role', 'Expected bot or worker');
  }
  const { workspace } = options;
  return Object.freeze({
    role: 'worker',
    description,
    backend,
    model: configured.model,
    workspace: directory(workspace, 'workspace'),
    instructions,
  });
}
