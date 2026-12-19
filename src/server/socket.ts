import { once } from 'node:events';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import type { Server } from 'node:http';
import { createConnection } from 'node:net';
import { platform } from 'node:os';

async function removeStale(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) {
    return;
  }
  if (!file.isSocket()) {
    throw new Error('Socket path occupied');
  }
  const probe = createConnection(path);
  try {
    await once(probe, 'connect');
    throw new Error('Socket in use');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ECONNREFUSED')) {
      throw error;
    }
    const current = lstatSync(path);
    if (!current.isSocket() || current.ino !== file.ino) {
      throw new Error('Socket changed', { cause: error });
    }
    unlinkSync(path);
  } finally {
    probe.destroy();
  }
}

export async function listen(server: Server, path: string) {
  if (Buffer.byteLength(path) > (platform() === 'darwin' ? 103 : 107)) {
    throw new Error('Socket path too long');
  }
  await removeStale(path);
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
}

export async function close(server: Server) {
  if (server.listening) {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
