// Provides helpers for cancelling work, including waiting, time limits and settling early when a signal aborts.

import { setTimeout as delay } from 'node:timers/promises';

// Waits ms milliseconds or rejects as soon as the signal aborts.
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal });
}

// Returns a signal that aborts when the given signal does, or after ms milliseconds, whichever comes first.
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  return AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(ms)]);
}

// Settles a promise early when the signal aborts. The work itself carries on.
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}
