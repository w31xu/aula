import assert from 'node:assert/strict';
import { appendFileSync, writeSync } from 'node:fs';
import { createRuntime } from '../../src/actor/runtime.ts';
import { openDatabase } from '../../src/actor/storage/database.ts';

function run() {
  const [, , path, boundary] = process.argv;
  assert.ok(path);
  const db = openDatabase(path);
  const runtime = createRuntime({
    database: db,
    behaviors: {
      bot: () => async (input, ctx) => {
        if (input.outcome) {
          return { type: 'reply', content: input.content };
        }
        const receipt = ctx.request('work', { receiver: worker, content: 'work' });
        if (boundary === 'retry') {
          writeSync(1, JSON.stringify({ input: input.id, worker, receipt }));
          process.kill(process.pid, 'SIGKILL');
        }
        return { type: 'defer' };
      },
      worker: () => async (m) => {
        if (boundary === 'retry') {
          appendFileSync(`${path}.calls`, m.id);
        }
        return { type: 'reply', content: 'answer' };
      },
    },
  });
  const bot = runtime.spawn('bot', 'bot');
  const worker = runtime.spawn('worker', 'worker');
  if (boundary === 'retry') {
    const [held] = runtime.listUnresolved();
    const receipt = runtime.send('input', { receiver: bot, content: 'original' });
    if (held) {
      assert.equal(held.message.id, receipt.id);
      runtime.resolve(held.message.id, held.revision, 'retry');
    }
    return;
  }
  const execute = db.exec.bind(db);
  // Interrupt after SQLite commits and before the dispatcher or a waiter sees the change.
  db.exec = (sql) => {
    execute(sql);
    if (sql !== 'COMMIT') {
      return;
    }
    const status = runtime.request('input')?.status;
    if (status === boundary && runtime.inspect(worker.id).head?.status !== 'processing') {
      if (status === 'processing' && !runtime.inspect(bot.id).outstanding) {
        return;
      }
      process.kill(process.pid, 'SIGKILL');
    }
  };
  runtime.send('input', { receiver: bot, content: 'original' });
}
run();
