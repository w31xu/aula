import assert from 'node:assert/strict';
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
        ctx.request('work', { receiver: worker, content: 'work' });
        return { type: 'defer' };
      },
      worker: () => async () => ({ type: 'reply', content: 'answer' }),
    },
  });
  const bot = runtime.spawn('bot', 'bot');
  const worker = runtime.spawn('worker', 'worker');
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
