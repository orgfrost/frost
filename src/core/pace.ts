// Holds uploads to the speed in `upload.limit`. Clients that send over a network wait here before each small piece, so a
// large chunk goes out evenly instead of in a burst.

import { sleep } from './abort.js';

// The largest piece sent at once while a limit applies.
export const pieceSize = 16 << 10;

let perSecond = 0;
let free = 0;

// Sets the limit in megabits per second for the whole process. 0 means none.
export function limitUploads(megabits: number): void {
  perSecond = megabits * 125_000;
  free = 0;
}

export const uploadsLimited = (): boolean => perSecond > 0;

// Waits until `bytes` more may be sent. Uploads running side by side share the limit by taking turns.
export async function pace(bytes: number, signal?: AbortSignal): Promise<void> {
  if (!perSecond) return;
  const now = performance.now();
  const start = Math.max(now, free);
  free = start + (bytes / perSecond) * 1000;
  if (start > now) await sleep(start - now, signal);
}
