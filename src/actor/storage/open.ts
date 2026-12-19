import { createActors } from './actors.ts';
import { openDatabase, UnknownCommit } from './database.ts';
import { createDeliveries } from './deliveries.ts';
import { createFinalDelivery } from './final.ts';
import { createInbox } from './inbox.ts';
import type { Envelope } from './messages.ts';
import { createRecovery } from './recovery.ts';

function isStorageError(error: unknown) {
  return (
    error instanceof UnknownCommit ||
    (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
  );
}

type StorageOptions = {
  database: string | ReturnType<typeof openDatabase>;
  mailboxCapacity?: number;
  maxContentBytes?: number;
  onStorageFailure?: () => void;
};

function createStorageGate(
  db: ReturnType<typeof openDatabase>,
  stop: () => Promise<void>,
  options: StorageOptions,
) {
  let isClosed = false;
  let hasFailed = false;
  let closing: Promise<void> | undefined;

  function beginShutdown() {
    closing ??= stop().then(() => {
      isClosed = true;
      if (typeof options.database === 'string') {
        db.close();
      }
    });
  }

  async function shutdown() {
    beginShutdown();
    await closing;
  }

  function fail() {
    if (!hasFailed) {
      hasFailed = true;
      process.stderr.write(`${JSON.stringify({ reason: 'storage_failure' })}\n`);
      beginShutdown();
      options.onStorageFailure?.();
    }
  }

  function checkOpen() {
    if (hasFailed || isClosed || !db.isOpen) {
      throw new Error('Runtime is closed');
    }
  }

  // Block other turns synchronously, before a rejected promise reaches the dispatcher.
  function guard<A extends unknown[], R>(call: (...args: A) => R) {
    return (...args: A) => {
      checkOpen();
      try {
        return call(...args);
      } catch (error) {
        if (isStorageError(error)) {
          fail();
        }
        throw error;
      }
    };
  }

  return { guard, fail, isDraining: () => closing !== undefined, shutdown };
}

export function openStorage(
  options: StorageOptions,
  keys: ReadonlySet<string>,
  hooks: Parameters<typeof createRecovery>[2],
  stop: () => Promise<void>,
) {
  const db =
    typeof options.database === 'string' ? openDatabase(options.database) : options.database;
  const { guard, fail, isDraining, shutdown } = createStorageGate(db, stop, options);
  try {
    const mailboxCapacity = options.mailboxCapacity ?? 100;
    const maxContentBytes = options.maxContentBytes ?? 65536;
    const inbox = createInbox(db, {
      behaviorKeys: keys,
      onSend: hooks.wake,
      isDraining,
      mailboxCapacity,
      maxContentBytes,
    });
    const actors = createActors(db, keys, isDraining);
    const deliveries = createDeliveries(db);
    const deliver = createFinalDelivery(db, mailboxCapacity);
    const recovery = createRecovery(db, mailboxCapacity, hooks);
    return {
      maxContentBytes,
      all: guard(recovery.all),
      request: guard(inbox.request),
      recent: guard(inbox.recent),
      detail: guard(recovery.detail),
      listUnresolved: guard(recovery.listUnresolved),
      resolve: guard((request: Parameters<typeof recovery.resolve>[0]) => {
        if (isDraining()) {
          throw new Error('Runtime is closed');
        }
        return recovery.resolve(request);
      }),
      actors: { start: guard(actors.start), stop: guard(actors.stop), fail: guard(actors.fail) },
      complete: guard((input: string, output?: Envelope | string) => {
        if (typeof output !== 'object') {
          deliveries.acknowledge(input, output ?? null);
          return;
        }
        const receiver = deliver(input, output);
        if (receiver !== undefined) {
          hooks.wake(receiver);
        }
      }),
      inbox: { spawn: guard(inbox.spawn), send: guard(inbox.send) },
      deliveries: {
        pending: guard(deliveries.pending),
        hold: guard(deliveries.hold),
        isReady: guard(deliveries.isReady),
        claim: guard((id: string) => !isDraining() && deliveries.claim(id)),
      },
      candidates: deliveries.candidates(),
      shutdown,
      fail,
    };
  } catch (error) {
    if (typeof options.database === 'string') {
      db.close();
    }
    throw error;
  }
}
