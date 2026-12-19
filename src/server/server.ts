import { mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { createRuntime } from '../actor/runtime.ts';
import { openDatabase } from '../actor/storage/database.ts';
import { ConfigError, loadConfig } from '../config.ts';
import { createRegistry } from './registry.ts';
import { close, listen } from './socket.ts';

export async function startServer(home?: string) {
  const { paths, values } = loadConfig(home);
  if ((statSync(paths.home).mode & 0o077) !== 0) {
    throw new ConfigError('Installation must be private. Run chmod 700 on the home directory.');
  }
  mkdirSync(dirname(paths.database), { recursive: true, mode: 0o700 });
  const db = openDatabase(paths.database);
  const server = createServer();
  let runtime: ReturnType<typeof createRuntime> | undefined;
  let closing: Promise<void> | undefined;
  async function shutdown() {
    await close(server);
    await runtime?.shutdown();
    db.close();
  }
  function stop() {
    closing ??= shutdown();
    return closing;
  }
  function fail() {
    process.exitCode = 1;
    return stop();
  }
  try {
    const registry = createRegistry(db);
    runtime = createRuntime({
      database: db,
      behaviors: {},
      concurrency: values.concurrency,
      deferDispatch: true,
      onStorageFailure: fail,
    });
    server.on('request', (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && req.url === '/agents') {
        try {
          res.end(JSON.stringify(registry.list()));
        } catch {
          res.writeHead(500).end('{}');
          fail().catch(() => {
            process.exitCode = 1;
          });
        }
        return;
      }
      res.writeHead(404).end('{}');
    });
    await listen(server, paths.socket);
    runtime.activate();
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
