type Dispatch = {
  concurrency: number;
  isReady: (id: string) => boolean;
  run: (id: string) => Promise<void>;
  onFailure: (id: string) => void;
};

export function createDispatcher({ concurrency, isReady, run, onFailure }: Dispatch) {
  const ready = new Set<string>();
  const running = new Map<string, PromiseWithResolvers<void>>();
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
      run(id)
        .then(() => release(id))
        .catch(() => {
          onFailure(id);
          release(id);
        });
    }
  }

  async function stop() {
    isClosing = true;
    ready.clear();
    await Promise.all(Array.from(running.values(), (turn) => turn.promise));
  }

  function pause(id: string) {
    ready.delete(id);
    return running.get(id)?.promise;
  }

  return { wake, stop, pause, isRunning: (id: string) => running.has(id) };
}
