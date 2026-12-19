type Dispatch = {
  concurrency: number;
  deferred: boolean;
  isReady: (id: string) => boolean;
  run: (id: string) => Promise<void>;
  onChange?: (() => void) | undefined;
  onFailure: (id: string) => void;
};

function dispatch(
  id: string,
  run: Dispatch['run'],
  release: (id: string) => void,
  fail: Dispatch['onFailure'],
) {
  run(id)
    .then(() => release(id))
    .catch(() => {
      fail(id);
      release(id);
    });
}

export function createDispatcher({
  concurrency,
  deferred,
  isReady,
  run,
  onFailure,
  onChange,
}: Dispatch) {
  const ready = new Set<string>();
  const running = new Map<string, PromiseWithResolvers<void>>();
  let isActive = !deferred;
  let isScheduled = false;
  let isClosing = false;

  function schedule() {
    if (isActive && !isClosing && !isScheduled && ready.size > 0 && running.size < concurrency) {
      isScheduled = true;
      setImmediate(pump);
    }
  }

  function wake(id: string) {
    onChange?.();
    if (!isClosing && !running.has(id) && !ready.has(id) && isReady(id)) {
      ready.add(id);
    }
    schedule();
  }

  function release(id: string) {
    // Recheck the durable head after clearing ownership, without yielding.
    running.get(id)?.resolve();
    running.delete(id);
    wake(id);
  }

  function pump() {
    isScheduled = false;
    let slots = Math.min(ready.size, concurrency - running.size);
    for (const id of ready) {
      if (isClosing || slots === 0) {
        break;
      }
      slots--;
      ready.delete(id);
      running.set(id, Promise.withResolvers<void>());
      dispatch(id, run, release, onFailure);
    }
  }

  async function stop() {
    isClosing = true;
    ready.clear();
    await Promise.all(Array.from(running.values(), (turn) => turn.promise));
  }

  return {
    activate() {
      isActive = true;
      schedule();
    },
    wake,
    stop,
    pause(id: string) {
      ready.delete(id);
      return running.get(id)?.promise;
    },
    isRunning: (id: string) => running.has(id),
  };
}
