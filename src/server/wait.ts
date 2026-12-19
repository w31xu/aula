import { hash } from 'node:crypto';
import type { RequestProgress, RequestResult } from '../protocol.ts';
import { HttpError } from './http.ts';

function snapshot(result: RequestResult, after: string | null) {
  if (result.status !== 'running' && result.status !== 'pending') {
    return result;
  }
  if (after === null) {
    return;
  }
  const progress =
    result.status === 'running'
      ? { status: result.status, runningAgents: result.runningAgents ?? [] }
      : { status: result.status };
  const cursor = hash('sha256', JSON.stringify(progress));
  return cursor === after ? undefined : { ...progress, cursor };
}

export function createWaiters() {
  const listeners = new Set<() => void>();
  function wait(read: () => RequestResult, signal: AbortSignal, after: string | null = null) {
    return new Promise<RequestResult | RequestProgress>((resolve, reject) => {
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
          const result = snapshot(read(), after);
          if (result) {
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
