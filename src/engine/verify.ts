// Verification downloads a sample of chunks and checks that the newest file list only references known chunks. Chunks
// that are missing or damaged are remembered, so the next backup uploads them again if it still has their contents, and
// every later check looks at them until a good copy is back.

import { parseID } from '../core/crypto.js';
import { errorMessage } from '../core/errors.js';
import { deleting } from '../core/locks.js';
import { ChunkError, isLost } from '../core/repo.js';
import { newestFirst } from '../core/snapshot.js';
import { syncDue, syncChunks, type ChunkSync } from './backup.js';
import { deletedSnapshots, listDeletions, newDeletions } from './delete.js';
import type { EngineLike, VerifyResult } from './types.js';

export function goneText(n: number): string {
  return n === 1
    ? '1 snapshot recorded locally is no longer present in backup storage'
    : `${n} snapshots recorded locally are no longer present in backup storage`;
}

// Says which snapshots were left out because their headers are lost or damaged.
export function unreadableText(ids: string[]): string {
  return ids.length === 1
    ? `1 snapshot can't be read, because its header is damaged: ${ids[0]}`
    : `${ids.length} snapshots can't be read, because their headers are damaged: ${ids.join(', ')}`;
}

// Replaces the manifest's snapshot headers with the ones in storage (reusing cached headers), counts known snapshots
// that have disappeared and lists the ones that can't be read. Snapshots someone deleted with Frost haven't disappeared.
export async function refreshSnapshots(e: EngineLike, signal?: AbortSignal) {
  if (!e.manifest) throw new Error('refreshing snapshots needs a manifest');
  const cached = e.manifest.snapshots();
  const unreadable: string[] = [];
  const snaps = await e.repo.snapshots(cached, signal, id => unreadable.push(id));
  const have = new Set(snaps.map(s => s.id));
  const absent = [...cached.keys()].filter(id => !have.has(id));
  const deleted = absent.length ? await deletedSnapshots(e.repo, signal) : new Set();
  const missing = absent.filter(id => !deleted.has(id)).length;
  signal?.throwIfAborted();
  await e.manifest.setSnapshots(snaps);
  return { snaps, missing, unreadable };
}

// Checks `n` sampled chunks and the newest file list, then saves the result for `status` and the browser. `full`
// refreshes the chunk list even when it isn't due.
export async function verify(e: EngineLike, n: number, full: boolean, signal?: AbortSignal): Promise<VerifyResult> {
  if (!e.manifest) throw new Error('verification needs a manifest');
  if (n < 0) throw new Error("verification sample can't be negative");
  const activity = async () => ({
    active: await deleting(e.repo, signal),
    records: (await listDeletions(e.repo, signal)).join(),
  });
  const before = await activity();
  let synced = full || !!(await newDeletions(e, signal)) || (await syncDue(e, signal));
  if (synced) await syncChunks(e, signal);

  // A snapshot that disappeared counts as a failure once; refreshing forgets it.
  const { snaps, missing: gone, unreadable } = await refreshSnapshots(e, signal);
  const manifest = e.manifest;
  const earlier = manifest.getMeta<VerifyResult>('verify')?.failures ?? [];
  const res: VerifyResult = {
    time: new Date().toISOString(),
    checked: 0,
    total: manifest.chunkCount(),
    failures: gone ? [goneText(gone)] : [],
  };

  // Remembers chunks as bad, or good again, and makes the next backup list storage when any are new.
  const bad = new Set(manifest.getMeta<ChunkSync>('chunk_sync')?.bad);
  const remember = (needed: boolean) =>
    manifest.putMeta('chunk_sync', {
      ...manifest.getMeta<ChunkSync>('chunk_sync'),
      ...(needed ? { needed } : {}),
      bad: [...bad],
    });

  // Downloads the sample, and every chunk that was bad before, with a pool of workers. A failed download is recorded by
  // index and doesn't stop the rest. getChunk checks authentication and the keyed ID.
  const sample = [...new Set([...bad, ...manifest.sampleChunks(n)])];
  const errors: (unknown | undefined)[] = new Array(sample.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(e.downloaders > 0 ? e.downloaders : 8, sample.length) }, async () => {
      while (next < sample.length) {
        signal?.throwIfAborted();
        const i = next++;
        try {
          await e.repo.getChunk(sample[i], signal);
        } catch (err) {
          errors[i] = err;
        }
      }
    }),
  );
  signal?.throwIfAborted();
  const reported = new Set(bad);

  // Another computer may have deleted a sampled chunk since the list was read. One that's off a fresh list was deleted
  // rather than lost, and the check of the newest file list below still finds anything it needs.
  if (errors.some(isLost)) {
    const after = await activity();
    if (before.active || after.active || before.records !== after.records) {
      await syncChunks(e, signal);
      synced = true;
      sample.forEach((id, i) => {
        if (isLost(errors[i]) && !reported.has(id) && !manifest.hasChunk(id)) errors[i] = undefined;
      });
    }
  }
  let known = !gone;
  if (unreadable.length) {
    res.failures!.push(unreadableText(unreadable));
    if (!earlier.includes(unreadableText(unreadable))) known = false;
  }
  const recovered: string[] = [];
  errors.forEach((err, i) => {
    if (err) {
      res.failures!.push(errorMessage(err));
      if (isLost(err)) bad.add(sample[i]);
      if (!reported.has(sample[i])) known = false;
    } else if (bad.delete(sample[i])) recovered.push(sample[i]);
  });
  res.checked += sample.length;
  if (bad.size !== reported.size || recovered.length) {
    await manifest.addChunks(new Map(recovered.map(id => [id, 0])));
    await remember(bad.size + recovered.length > reported.size);
  }

  // Every chunk the newest file list references must be in the local chunk list. Another computer may have saved that
  // snapshot since the list was last checked, so a list that wasn't just refreshed gets one more chance.
  const newest = [...snaps].sort(newestFirst)[0];
  if (newest) {
    res.checked++;
    try {
      const tree = await e.repo.loadTree(newest.id, signal);
      const findUnknown = () => {
        const unknown = new Set<string>();
        for (const f of tree.files) {
          signal?.throwIfAborted();
          for (const id of f.chunks ?? []) {
            try {
              if (!manifest.hasChunk(parseID(id))) unknown.add(id);
            } catch {
              unknown.add(id);
            }
          }
        }
        return [...unknown];
      };
      let unknown = findUnknown();
      if (unknown.length && !synced) {
        await syncChunks(e, signal);
        synced = true;
        unknown = findUnknown();
      }
      if (unknown.length) {
        res.failures!.push(`snapshot ${newest.id} references ${unknown.length} missing or invalid chunks`);
        if (!unknown.every(id => reported.has(id))) known = false;
        await remember(true);
      }
    } catch (err) {
      signal?.throwIfAborted();
      if (isLost(err) && !(await e.repo.snapshotIDs(signal)).includes(newest.id)) return finish();
      res.failures!.push(`snapshot ${newest.id} file list: ${errorMessage(err)}`);
      known = false;

      // A file list that can't be read any more is replaced by the next backup, even when no files changed.
      if (isLost(err)) {
        if (err instanceof ChunkError) bad.add(err.id);
        await remember(true);
        await manifest.putMeta('last_saved', null);
      }
    }
  }

  return finish();

  async function finish(): Promise<VerifyResult> {
    signal?.throwIfAborted();
    res.failures!.sort();
    if (res.failures!.length && known) res.known = true;
    await manifest.putMeta('verify', res);
    return res;
  }
}
