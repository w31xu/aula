import { createDispatcher } from './dispatcher.ts';
import { createActors } from './storage/actors.ts';
import { openDatabase } from './storage/database.ts';
import { createDeliveries } from './storage/deliveries.ts';
import { createFinalDelivery } from './storage/final.ts';
import { createInbox } from './storage/inbox.ts';
import { type Envelope, snapshot, validate } from './storage/messages.ts';
import { createSupervisor } from './supervisor.ts';
import type { ActorContext, Behavior, BehaviorFactory, Message, Outgoing } from './types.ts';

type RuntimeOptions = {
  database: string;
  behaviors: Record<string, BehaviorFactory>;
  concurrency?: number;
  handlerTimeoutMs?: number;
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
    const mailboxCapacity = options.mailboxCapacity ?? 100;
    const maxContentBytes = options.maxContentBytes ?? 65536;
    const inbox = createInbox(db, {
      behaviorKeys: keys,
      onSend,
      isDraining,
      mailboxCapacity,
      maxContentBytes,
    });
    const actors = createActors(db, keys, isDraining);
    const deliveries = createDeliveries(db);
    const deliver = createFinalDelivery(db, mailboxCapacity);
    return {
      maxContentBytes,
      actors: { start: guard(actors.start), stop: guard(actors.stop), fail: guard(actors.fail) },
      complete: guard((input: string, output?: Envelope) => {
        if (!output) {
          deliveries.acknowledge(input);
          return;
        }
        const receiver = deliver(input, output);
        if (receiver !== undefined) {
          onSend(receiver);
        }
      }),
      inbox: { spawn: guard(inbox.spawn), send: guard(inbox.send) },
      deliveries: {
        pending: guard(deliveries.pending),
        isReady: guard(deliveries.isReady),
        claim: guard((id: string) => !isDraining() && deliveries.claim(id)),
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

function createContext(input: Message, inbox: ReturnType<typeof createInbox>, timeout?: number) {
  const controller = new AbortController();
  const timer =
    timeout === undefined
      ? undefined
      : setTimeout(() => {
          controller.abort(new DOMException('Handler deadline exceeded', 'TimeoutError'));
        }, timeout);
  let isActive = true;
  function check() {
    if (!isActive) {
      throw new Error('Actor context expired');
    }
  }
  const context: ActorContext = {
    self: input.receiver,
    signal: controller.signal,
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
      clearTimeout(timer);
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
  maxContentBytes: number,
) {
  try {
    const result = await behavior(message, turn.context);
    turn.expire();
    if (result === undefined) {
      return { success: true } as const;
    }
    const output = snapshot(result);
    validate(output, maxContentBytes);
    return { success: true, output } as const;
  } catch {
    turn.expire();
    return { success: false } as const;
  }
}

function createRunner(
  storage: ReturnType<typeof openStorage>,
  supervisor: ReturnType<typeof createSupervisor>,
  timeout?: number,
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
      storage.actors.fail(actorId);
      report(actorId, message.id, 'factory_failure');
      return;
    }
    if (!deliveries.claim(message.id)) {
      return;
    }
    const turn = createContext(message, inbox, timeout);
    const result = await invoke(behavior, message, turn, storage.maxContentBytes);
    if (!result.success) {
      supervisor.discard(actorId);
      report(actorId, message.id, 'handler_failure');
      return;
    }
    storage.complete(message.id, result.output);
  }

  return run;
}

export function createRuntime(options: RuntimeOptions) {
  const timeout = options.handlerTimeoutMs;
  if (
    timeout !== undefined &&
    (!Number.isInteger(timeout) || timeout < 1 || timeout > 2147483647)
  ) {
    throw new RangeError('Invalid handler timeout');
  }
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
    run: createRunner(storage, supervisor, timeout),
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
    async stop(id: string) {
      storage.actors.stop(id);
      await dispatcher.pause(id);
      supervisor.discard(id);
    },
    start(id: string) {
      if (dispatcher.isRunning(id)) {
        throw new Error('Actor has an active turn');
      }
      storage.actors.start(id);
      dispatcher.wake(id);
    },
    shutdown: storage.shutdown,
  };
}
