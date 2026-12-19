import { mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { createRuntime } from '../actor/runtime.ts';
import { openDatabase } from '../actor/storage/database.ts';
import { isStorageError } from '../actor/storage/open.ts';
import { ConfigError, loadConfig } from '../config.ts';
import { logFailure } from '../log.ts';
import { serve } from './http.ts';
import { createRegistry } from './registry.ts';
import { routes } from './routes.ts';
import { close, listen } from './socket.ts';
import { createWaiters } from './wait.ts';

export async function startServer(home?: string, verified: ReadonlySet<string> = new Set()) {
  const { paths, values } = loadConfig(home);
  if ((statSync(paths.home).mode & 0o077) !== 0) {
    throw new ConfigError('Installation must be private. Run chmod 700 on the home directory.');
  }
  mkdirSync(dirname(paths.database), { recursive: true, mode: 0o700 });
  const db = openDatabase(paths.database);
  const server = createServer();
  let runtime: ReturnType<typeof createRuntime> | undefined;
  let api: ReturnType<typeof routes> | undefined;
  let closing: Promise<void> | undefined;
  async function shutdown() {
    // Resets may still need the runtime while other mailboxes must stay idle.
    await Promise.all([runtime?.stopDispatch(), close(server), api?.drain()]);
    await runtime?.shutdown();
    db.close();
  }
  function stop() {
    closing ??= shutdown();
    return closing;
  }
  function fail() {
    process.exitCode = 1;
    stop().catch(() => logFailure({ operation: 'shutdown', reason: 'shutdown_failure' }));
  }
  function onError(error: unknown) {
    if (isStorageError(error)) {
      runtime?.failStorage();
    }
  }
  try {
    const waiters = createWaiters();
    const registry = createRegistry(db, { paths, values }, () => runtime, verified);
    runtime = createRuntime({
      database: db,
      behaviors: registry.behaviors,
      concurrency: values.concurrency,
      handlerTimeoutMs: values.handlerTimeoutMs,
      deferDispatch: true,
      onStorageFailure: fail,
      onChange: waiters.notify,
    });
    await registry.recover(runtime);
    api = routes(registry, runtime, waiters);
    serve(server, api.route, onError);
    await listen(server, paths.socket);
    runtime.activate();
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
