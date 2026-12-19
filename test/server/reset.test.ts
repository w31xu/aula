import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'vitest';
import { installation } from './fixture.ts';

for (const FAILURE of ['disconnect', 'HTTP 500']) {
  test(`reset reports ${FAILURE} without guessing success from a new session`, {
    timeout: 6000,
  }, async (t) => {
    const { paths } = installation(t);
    const requests: string[] = [];
    const agent = {
      id: 'original-actor',
      name: 'review',
      sessionId: 'original-session',
      status: 'enabled',
    };
    const server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'POST') {
        agent.sessionId = 'new-session';
        agent.status = 'stopped';
        if (FAILURE === 'disconnect') {
          req.socket.destroy();
        } else {
          res.writeHead(500).end(JSON.stringify({ error: 'Server failure' }));
        }
        return;
      }
      res.end(JSON.stringify(req.url === '/agents' ? [agent] : agent));
    });
    server.listen(paths.socket);
    await once(server, 'listening');
    t.onTestFinished(() => {
      server.close();
    });
    const child = spawn(process.execPath, [
      'src/cli/main.ts',
      '--home',
      paths.home,
      'reset',
      'review',
    ]);
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      stderr += text;
    });
    assert.deepEqual(await once(child, 'close'), [1, null]);
    assert.deepEqual(requests, [
      'GET /agents',
      'GET /agents/original-actor',
      'POST /agents/original-actor/reset',
    ]);
    for (const part of [
      'unknown',
      'original-actor',
      'original-session',
      'inspect',
      'review',
      'confirms replacement',
      'start only if the agent is stopped',
      paths.home,
    ]) {
      assert.ok(stderr.includes(part), stderr);
    }
  });
}
