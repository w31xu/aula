import { logFailure } from '../../log.ts';
import type { Message, Outgoing } from '../types.ts';
import { createActors } from './actors.ts';
import { openDatabase, UnknownCommitError } from './database.ts';
import { createDeliveries } from './deliveries.ts';
import { createFinalDelivery } from './final.ts';
import { createInbox } from './inbox.ts';
import type { Envelope } from './messages.ts';
import { createRecovery } from './recovery.ts';

export function isStorageError(error: unknown) {
  return (
    error instanceof UnknownCommitError ||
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

  function fail(actorId?: string, messageId?: string) {
    if (!hasFailed) {
      hasFailed = true;
      logFailure({ operation: 'storage', reason: 'storage_failure' }, actorId, messageId);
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
  function guard<A extends unknown[], R>(
    call: (...args: A) => R,
    context?: NoInfer<(...args: A) => [actorId?: string | undefined, messageId?: string]>,
  ) {
    return (...args: A) => {
      checkOpen();
      try {
        return call(...args);
      } catch (error) {
        if (isStorageError(error)) {
          fail(...(context?.(...args) ?? []));
        }
        throw error;
      }
    };
  }

  return { guard, fail, isDraining: () => closing !== undefined, shutdown };
}

function actor(id: string): [string] {
  return [id];
}

function turn(message?: Message): [string?, string?] {
  return message ? [message.receiver.id, message.id] : [];
}

function sender(_key: string, output: Outgoing, input?: Message) {
  return input ? turn(input) : actor(output.receiver.id);
}

function completion(
  deliveries: ReturnType<typeof createDeliveries>,
  deliver: ReturnType<typeof createFinalDelivery>,
  wake: (id: string) => void,
) {
  return (message: Message, output?: Envelope | string) => {
    const receiver =
      typeof output === 'object'
        ? deliver(message.id, output)
        : deliveries.acknowledge(message.id, output ?? null);
    if (receiver !== undefined) {
      wake(receiver);
    }
  };
}

function whenOpen(
  isDraining: () => boolean,
  resolve: ReturnType<typeof createRecovery>['resolve'],
) {
  return (request: Parameters<typeof resolve>[0]) => {
    if (isDraining()) {
      throw new Error('Runtime is closed');
    }
    return resolve(request);
  };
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
    const limits = { mailboxCapacity, maxContentBytes, behaviorKeys: keys };
    const inbox = createInbox(db, { onSend: hooks.wake, isDraining, ...limits });
    const actors = createActors(db, keys, isDraining);
    const deliveries = createDeliveries(db);
    const deliver = createFinalDelivery(db, mailboxCapacity);
    const recovery = createRecovery(db, mailboxCapacity, hooks);
    const resolve = whenOpen(isDraining, recovery.resolve);
    return {
      maxContentBytes,
      all: guard(recovery.all),
      queries: {
        request: guard(inbox.request),
        hasRequest: guard(inbox.hasRequest),
        dependencies: guard(inbox.dependencies),
        recent: guard(inbox.recent, actor),
        mailbox: guard(recovery.mailbox, actor),
      },
      detail: guard(recovery.detail, actor),
      listUnresolved: guard(recovery.listUnresolved),
      resolve: guard(resolve, ({ id }) => [undefined, id]),
      actors: {
        start: guard(actors.start, actor),
        stop: guard(actors.stop, actor),
        fail: guard(actors.fail, actor),
      },
      complete: guard(completion(deliveries, deliver, hooks.wake), turn),
      inbox: {
        spawn: guard(inbox.spawn, (_key, _behavior, input?) => turn(input)),
        send: guard(inbox.send, sender),
      },
      deliveries: {
        pending: guard(deliveries.pending, actor),
        hold: guard(deliveries.hold, turn),
        defer: guard(deliveries.defer, turn),
        isReady: guard(deliveries.isReady, actor),
        claim: guard(
          (message: Message) => (isDraining() ? undefined : deliveries.claim(message.id)),
          turn,
        ),
      },
      candidates: deliveries.candidates(),
      shutdown,
      guard,
      fail,
    };
  } catch (error) {
    if (typeof options.database === 'string') {
      db.close();
    }
    throw error;
  }
}
