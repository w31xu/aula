type Dispatch = {
  concurrency: number;
  isReady: (id: string) => boolean;
  run: (id: string) => Promise<void>;
  onFailure: (id: string) => void;
};

export function createDispatcher({ concurrency, isReady, run, onFailure }: Dispatch) {
  const ready = new Set<string>();
  const running = new Set<string>();
  const drained = Promise.withResolvers<void>();
  let isScheduled = false;
  let isClosing = false;

  function schedule() {
    if (!isClosing && !isScheduled && ready.size > 0 && running.size < concurrency) {
      isScheduled = true;
      setImmediate(pump);
    }
  }

  function wake(id: string) {
    if (!isClosing && !running.has(id) && !ready.has(id) && isReady(id)) {
      ready.add(id);
    }
    schedule();
  }

  function release(id: string) {
    // Recheck the durable head after clearing ownership, without yielding.
    running.delete(id);
    if (isClosing && running.size === 0) {
      drained.resolve();
    }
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
      running.add(id);
      run(id)
        .then(() => release(id))
        .catch(() => {
          onFailure(id);
          release(id);
        });
    }
  }

  function stop() {
    isClosing = true;
    ready.clear();
    if (running.size === 0) {
      drained.resolve();
    }
    return drained.promise;
  }

  return { wake, stop };
}
