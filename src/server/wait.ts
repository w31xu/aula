import type { RequestResult } from '../protocol.ts';
import { HttpError } from './http.ts';

export function createWaiters() {
  const listeners = new Set<() => void>();
  function wait(read: () => RequestResult, signal: AbortSignal) {
    return new Promise<RequestResult>((resolve, reject) => {
      function remove() {
        listeners.delete(check);
        signal.removeEventListener('abort', cancel);
      }
      function cancel() {
        remove();
        reject(new HttpError(503, 'Wait cancelled'));
      }
      function check() {
        try {
          const result = read();
          if (result.status !== 'running' && result.status !== 'pending') {
            remove();
            resolve(result);
          }
        } catch (error) {
          remove();
          reject(error);
        }
      }
      if (signal.aborted) {
        cancel();
        return;
      }
      listeners.add(check);
      signal.addEventListener('abort', cancel, { once: true });
      check();
    });
  }
  function notify() {
    for (const check of listeners) {
      check();
    }
  }
  return { wait, notify };
}
