import type { DatabaseSync } from 'node:sqlite';
import { failureReason } from '../failure.ts';
import { logFailure } from '../log.ts';
import { createDispatcher } from './dispatcher.ts';
import { snapshot, validate, validateContent } from './storage/messages.ts';
import { openStorage } from './storage/open.ts';
import type { Decision } from './storage/recovery.ts';
import { createSupervisor } from './supervisor.ts';
import type { ActorContext, Behavior, BehaviorFactory, Message, Outgoing } from './types.ts';

type RuntimeOptions = {
  database: string | DatabaseSync;
  deferDispatch?: boolean;
  onChange?: () => void;
  onStorageFailure?: () => void;
  behaviors: Record<string, BehaviorFactory>;
  concurrency?: number;
  handlerTimeoutMs?: number;
  mailboxCapacity?: number;
  maxContentBytes?: number;
};

function createContext(
  input: Message,
  inbox: ReturnType<typeof openStorage>['inbox'],
  attempt: number,
  timeout?: number,
) {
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
    attempt,
    signal: controller.signal,
    request(key, message) {
      check();
      return inbox.send(key, message, input, true);
    },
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

function replyTo(message: Message, content: string) {
  return message.sender === null || message.localInputId !== undefined
    ? content
    : { receiver: message.sender.id, content, inReplyTo: message.id };
}

function translate(
  result: Awaited<ReturnType<Behavior>>,
  message: Message,
  maxContentBytes: number,
) {
  if (result === undefined) {
    return { success: true } as const;
  }
  if ('type' in result) {
    if (result.type === 'defer' && Object.keys(result).length === 1) {
      return { success: true, deferred: true } as const;
    }
    const { type } = result;
    if (type !== 'reply' || 'receiver' in result) {
      throw new Error('Invalid reply');
    }
    const { content } = result;
    validateContent(content, maxContentBytes);
    const output = replyTo(message, content);
    return { success: true, output } as const;
  }
  if (message.localInputId !== undefined) {
    throw new Error('Expected a collaboration result');
  }
  const output = snapshot(result);
  validate(output, maxContentBytes);
  return { success: true, output } as const;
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
    return translate(result, message, maxContentBytes);
  } catch (error) {
    turn.expire();
    const reason = turn.context.signal.aborted ? 'handler_timeout' : failureReason(error);
    return { success: false, reason } as const;
  }
}

function createRunner(
  storage: ReturnType<typeof openStorage>,
  supervisor: ReturnType<typeof createSupervisor>,
  timeout?: number,
) {
  const { inbox, deliveries } = storage;
  function acquire(message: Message, behaviorKey: string) {
    const actorId = message.receiver.id;
    try {
      return supervisor.acquire(message.receiver, behaviorKey);
    } catch {
      storage.actors.fail(actorId);
      logFailure({ operation: 'factory', reason: 'factory_failure' }, actorId, message.id);
      return;
    }
  }
  function settle(message: Message, result: Awaited<ReturnType<typeof invoke>>) {
    const actorId = message.receiver.id;
    if (result.success && result.deferred !== true) {
      storage.complete(message, result.output);
      return;
    }
    if (result.success && deliveries.defer(message) === true) {
      return;
    }
    const reason = result.success === true ? 'handler_failure' : result.reason;
    supervisor.discard(actorId);
    deliveries.hold(message, reason);
    logFailure({ operation: 'handler', reason }, actorId, message.id);
  }
  async function run(actorId: string) {
    const head = deliveries.pending(actorId);
    if (head === undefined) {
      return;
    }
    const { message, behaviorKey } = head;
    const behavior = acquire(message, behaviorKey);
    if (!behavior) {
      return;
    }
    const attempt = deliveries.claim(message);
    if (attempt === undefined) {
      return;
    }
    const turn = createContext(message, inbox, attempt, timeout);
    const result = await invoke(behavior, message, turn, storage.maxContentBytes);
    settle(message, result);
  }

  return run;
}

function createInspector(storage: ReturnType<typeof openStorage>) {
  function inspect(): ReturnType<typeof storage.all>;
  function inspect(id: string): ReturnType<typeof storage.detail>;
  function inspect(id?: string) {
    return id === undefined ? storage.all() : storage.detail(id);
  }
  return inspect;
}

function limits(options: RuntimeOptions) {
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
  return { timeout, concurrency };
}

export function createRuntime(options: RuntimeOptions) {
  const { timeout, concurrency } = limits(options);
  const factories = new Map(Object.entries(options.behaviors));
  const supervisor = createSupervisor(factories);
  const storage = openStorage(
    options,
    new Set(factories.keys()),
    {
      wake: (id) => dispatcher.wake(id),
      isRunning: (id) => dispatcher.isRunning(id),
      discard: supervisor.discard,
    },
    () => dispatcher.stop(),
  );
  const { inbox, deliveries } = storage;
  const dispatcher = createDispatcher({
    concurrency,
    deferred: options.deferDispatch === true,
    isReady: deliveries.isReady,
    run: createRunner(storage, supervisor, timeout),
    onFailure: storage.fail,
    onChange: options.onChange,
  });

  storage.candidates.forEach(dispatcher.wake);

  return {
    activate: dispatcher.activate,
    stopDispatch: dispatcher.stop,
    guardStorage: storage.guard,
    failStorage: storage.fail,
    inspect: createInspector(storage),
    request: storage.request,
    hasRequest: storage.hasRequest,
    dependencies: storage.dependencies,
    recent: storage.recent,
    listUnresolved: storage.listUnresolved,
    resolve(id: string, revision: number, decision: Decision) {
      return storage.resolve({ id, revision, decision });
    },
    spawn(requestId: string, key: string) {
      return inbox.spawn(requestId, key);
    },
    send(requestId: string, message: Outgoing) {
      return inbox.send(requestId, message);
    },
    async stop(id: string) {
      storage.actors.stop(id);
      options.onChange?.();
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
