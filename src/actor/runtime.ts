import { createDispatcher } from './dispatcher.ts';
import { openDatabase } from './storage/database.ts';
import { createDeliveries } from './storage/deliveries.ts';
import { createInbox } from './storage/inbox.ts';
import { createSupervisor } from './supervisor.ts';
import type { ActorContext, Behavior, BehaviorFactory, Message, Outgoing } from './types.ts';

type RuntimeOptions = {
  database: string;
  behaviors: Record<string, BehaviorFactory>;
  concurrency?: number;
  mailboxCapacity?: number;
  maxContentBytes?: number;
};

function isStorageError(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR';
}

function createStorageGate(db: ReturnType<typeof openDatabase>, stop: () => Promise<void>) {
  let hasFailed = false;
  let closing: Promise<void> | undefined;

  function beginShutdown() {
    closing ??= stop().then(() => db.close());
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
    }
  }

  function checkOpen() {
    if (hasFailed || !db.isOpen) {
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

function openStorage(
  options: RuntimeOptions,
  keys: ReadonlySet<string>,
  onSend: (id: string) => void,
  stop: () => Promise<void>,
) {
  const db = openDatabase(options.database);
  const { guard, fail, isDraining, shutdown } = createStorageGate(db, stop);
  try {
    const inbox = createInbox(db, {
      behaviorKeys: keys,
      onSend,
      isDraining,
      mailboxCapacity: options.mailboxCapacity ?? 100,
      maxContentBytes: options.maxContentBytes ?? 65536,
    });
    const deliveries = createDeliveries(db);
    return {
      inbox: { spawn: guard(inbox.spawn), send: guard(inbox.send) },
      deliveries: {
        pending: guard(deliveries.pending),
        isReady: guard(deliveries.isReady),
        fail: guard(deliveries.fail),
        claim: guard((id: string) => !isDraining() && deliveries.claim(id)),
        acknowledge: guard(deliveries.acknowledge),
      },
      candidates: deliveries.candidates(),
      shutdown,
      fail,
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function createContext(input: Message, inbox: ReturnType<typeof createInbox>) {
  let isActive = true;
  function check() {
    if (!isActive) {
      throw new Error('Actor context expired');
    }
  }
  const context: ActorContext = {
    self: input.receiver,
    signal: new AbortController().signal,
    spawn(key, behaviorKey) {
      check();
      return inbox.spawn(key, behaviorKey, input);
    },
    send(key, message) {
      check();
      return inbox.send(key, message, input);
    },
  };
  return {
    context: Object.freeze(context),
    expire() {
      isActive = false;
    },
  };
}

function report(actorId: string, messageId: string, reason: string) {
  process.stderr.write(`${JSON.stringify({ actorId, messageId, reason })}\n`);
}

async function invoke(
  behavior: Behavior,
  message: Message,
  turn: ReturnType<typeof createContext>,
) {
  try {
    const result: unknown = await behavior(message, turn.context);
    return result === undefined;
  } catch {
    return false;
  } finally {
    turn.expire();
  }
}

function createRunner(
  storage: ReturnType<typeof openStorage>,
  supervisor: ReturnType<typeof createSupervisor>,
) {
  const { inbox, deliveries } = storage;
  async function run(actorId: string) {
    const head = deliveries.pending(actorId);
    if (!head) {
      return;
    }
    const { message, behaviorKey } = head;
    let behavior: Behavior;
    try {
      behavior = supervisor.acquire(message.receiver, behaviorKey);
    } catch {
      deliveries.fail(actorId);
      report(actorId, message.id, 'factory_failure');
      return;
    }
    if (!deliveries.claim(message.id)) {
      return;
    }
    const turn = createContext(message, inbox);
    if (!(await invoke(behavior, message, turn))) {
      supervisor.discard(actorId);
      report(actorId, message.id, 'handler_failure');
      return;
    }
    deliveries.acknowledge(message.id);
  }

  return run;
}

export function createRuntime(options: RuntimeOptions) {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError('Concurrency must be a positive integer');
  }
  const factories = new Map(Object.entries(options.behaviors));
  const supervisor = createSupervisor(factories);
  const storage = openStorage(
    options,
    new Set(factories.keys()),
    (id) => dispatcher.wake(id),
    () => dispatcher.stop(),
  );
  const { inbox, deliveries } = storage;
  const dispatcher = createDispatcher({
    concurrency,
    isReady: deliveries.isReady,
    run: createRunner(storage, supervisor),
    onFailure: storage.fail,
  });

  for (const id of storage.candidates) {
    dispatcher.wake(id);
  }

  return {
    spawn(requestId: string, key: string) {
      return inbox.spawn(requestId, key);
    },
    send(requestId: string, message: Outgoing) {
      return inbox.send(requestId, message);
    },
    shutdown: storage.shutdown,
  };
}
