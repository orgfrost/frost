// Deletes snapshots and the data only they use. Snapshots share chunks, so a deletion reads the file lists of every
// other snapshot first and keeps each chunk they mention.
//
// The order means a deletion can stop anywhere and be finished later:
//
//   1. Lock the storage, so no computer is backing up.
//   2. Store a record under `deletions/` that names the snapshots. Other computers list storage again when they see a
//      record they don't know, instead of trusting the chunk list in their manifest.
//   3. Delete the snapshot headers, then file data, then file lists and last `trees/<id>`.
//
// A tree without a header that a record names is therefore an unfinished deletion, and the next one finishes it.

import { randomUUID } from 'node:crypto';
import { errorMessage } from '../core/errors.js';
import { LockConflict, StorageLock } from '../core/locks.js';
import type { Manifest } from '../core/manifest.js';
import { APIError } from '../core/permafrost.js';
import { chunkKey, isLost, parallel, type Repo } from '../core/repo.js';
import { newestFirst, sameHost, type Snapshot } from '../core/snapshot.js';
import type { ChunkSync } from './backup.js';
import type { EngineLike } from './types.js';

// Deletion records

interface DeletionRecord {
  host: string;
  time: string;
  snapshots: string[];
}

// Records older than this are removed. A manifest's chunk list is trusted for seven days at most, so no computer still
// needs them.
const recordDays = 90;

const recordTime = (at: Date) => at.toISOString().slice(0, 19).replaceAll(/[-:]/g, '').toLowerCase();

export const listDeletions = async (repo: Repo, signal?: AbortSignal): Promise<string[]> =>
  (await repo.backend.list('deletions/', signal)).sort();

// Reads which snapshots the records name. An unreadable record only means a deletion can't be resumed from it.
export async function deletedSnapshots(repo: Repo, signal?: AbortSignal): Promise<Set<string>> {
  const ids = await parallel(
    await listDeletions(repo, signal),
    8,
    async key => {
      try {
        return (await repo.getJSON<DeletionRecord>(key, signal)).snapshots;
      } catch (error) {
        if (isLost(error) || error instanceof SyntaxError) return [];
        throw error;
      }
    },
    signal,
  );
  return new Set(ids.flat());
}

// Returns every record in storage when this manifest hasn't seen them all, which makes its chunk list out of date.
export async function newDeletions(e: EngineLike, signal?: AbortSignal): Promise<string[] | undefined> {
  const all = await listDeletions(e.repo, signal);
  const seen = new Set(e.manifest!.getMeta<string[]>('deletions_seen'));
  return all.some(key => !seen.has(key)) ? all : undefined;
}

// Names this computer's manifest on its storage locks.
export async function lockOwner(manifest: Manifest): Promise<string> {
  let owner = manifest.getMeta<string>('lock_owner');
  if (!owner) await manifest.putMeta('lock_owner', (owner = randomUUID()));
  return owner;
}

// Reading file lists

// Finds chunk IDs in the raw JSON of a file list. A match that isn't really an ID, like a link to a file named after a
// hash, only keeps a chunk or names one that doesn't exist.
const quotedID = /"([0-9a-f]{64})"/g;
const sizedFile = /"size":(\d+),"chunks":\[([^\]]*)\]/g;
const edge = 65;

interface Piece {
  head: string;
  tail: string;
  whole: boolean;
}

// Thrown when a snapshot that stays has lost its file list, so nobody can tell which chunks it needs.
export class UnknownNeedsError extends Error {
  constructor(readonly id: string) {
    super(
      `the file list of snapshot ${id} is missing or damaged, so Frost can't tell which data it needs. Nothing was deleted. That snapshot can't be restored, so delete it too`,
    );
  }
}

export interface DeleteProgress {
  phase: 'reading' | 'deleting';
  done: number;
  total: number;
}

type Report = (progress: DeleteProgress) => void;

// Lists snapshots that can be deleted. `saved` ones have headers and `orphans` have only a tree left. An orphan that a
// record names is an `unfinished` deletion. Any other was left by a backup that stopped, or belongs to one still running.
export async function deletable(
  repo: Repo,
  signal?: AbortSignal,
): Promise<{ saved: string[]; orphans: string[]; unfinished: string[] }> {
  const saved = await repo.snapshotIDs(signal);
  const have = new Set(saved);
  const orphans = (await repo.treeIDs(signal)).filter(id => !have.has(id));
  if (!orphans.length) return { saved, orphans, unfinished: [] };
  const deleted = await deletedSnapshots(repo, signal);
  return { saved, orphans, unfinished: orphans.filter(id => deleted.has(id)) };
}

// Works out what deleting some snapshots removes, then does it. Planning changes nothing.
export class Deletion {
  // `chunks` maps each chunk only these snapshots use to its size, as far as it's known. `lists` holds the ones that
  // are pieces of file lists.
  readonly chunks = new Map<string, number>();
  readonly #lists = new Set<string>();
  // The snapshots to delete, including earlier deletions that stopped partway.
  targets: string[] = [];
  // Counts snapshots whose own file list is damaged. Their data can't be found, so it stays in storage.
  unreadable = 0;
  // Set once everything is deleted.
  finished = false;

  #trees = new Map<string, string[] | undefined>();
  #keep = new Set<string>();
  #pieces = new Map<string, Piece>();
  #struck = new Set<string>();

  private constructor(
    private e: EngineLike,
    private ids: string[],
  ) {}

  // Estimates the space this frees, before compression.
  get bytes(): number {
    let total = 0;
    for (const size of this.chunks.values()) total += size;
    return total;
  }

  static async plan(e: EngineLike, ids: string[], signal?: AbortSignal, report?: Report): Promise<Deletion> {
    if (!e.manifest) throw new Error('deleting snapshots needs a manifest');
    const plan = new Deletion(e, ids);
    const { targets, keep } = await plan.#survey(signal);
    plan.targets = targets;
    await plan.#collect(signal);
    await plan.#strike(keep, signal, report);
    return plan;
  }

  // Splits what's in storage into snapshots to delete and ones to keep. A tree without a header that no record names
  // may belong to a backup that's about to finish, so it's kept.
  async #survey(signal?: AbortSignal): Promise<{ targets: string[]; keep: string[] }> {
    const { saved, unfinished } = await deletable(this.e.repo, signal);
    const targets = new Set([...this.ids, ...unfinished]);
    const all = new Set([...saved, ...(await this.e.repo.treeIDs(signal))]);
    return { targets: [...targets], keep: [...all].filter(id => !targets.has(id)) };
  }

  // Loads a tree's list of pieces, or `undefined` when it's lost.
  async #tree(id: string, signal?: AbortSignal): Promise<string[] | undefined> {
    if (!this.#trees.has(id))
      try {
        this.#trees.set(id, (await this.e.repo.loadTreeIndex(id, signal)).chunks);
      } catch (error) {
        if (!isLost(error) && !(error instanceof SyntaxError)) throw error;
        this.#trees.set(id, undefined);
      }
    return this.#trees.get(id);
  }

  // Downloads a piece of a file list as text with one character for each byte, and remembers its edges.
  async #read(id: string, signal?: AbortSignal): Promise<string> {
    const text = (await this.e.repo.getChunk(id, signal)).toString('latin1');
    const whole = text.length <= 2 * edge;
    this.#pieces.set(id, { head: whole ? text : text.slice(0, edge), tail: text.slice(-edge), whole });
    return text;
  }

  // Finds the IDs cut in two between one piece of a list and the next.
  *#seams(list: string[]): Iterable<string> {
    let carry = '';
    for (const id of list) {
      const piece = this.#pieces.get(id);
      if (!piece) {
        carry = '';
        continue;
      }
      for (const match of (carry + piece.head).matchAll(quotedID)) yield match[1];
      carry = piece.whole ? (carry + piece.head).slice(-edge) : piece.tail;
    }
  }

  // Gathers every chunk the snapshots to delete mention.
  async #collect(signal?: AbortSignal): Promise<void> {
    const lists: string[][] = [];
    for (const id of this.targets) {
      const list = await this.#tree(id, signal);
      if (list) lists.push(list);
      else this.unreadable++;
    }
    const damaged = new Set<string>();
    await parallel(
      [...new Set(lists.flat())],
      8,
      async id => {
        let text: string;
        try {
          text = await this.#read(id, signal);
        } catch (error) {
          if (!isLost(error)) throw error;
          damaged.add(id);
          return;
        }
        for (const [, size, chunks] of text.matchAll(sizedFile)) {
          const ids = [...chunks.matchAll(quotedID)].map(match => match[1]);
          for (const chunk of ids) this.chunks.set(chunk, Math.round(Number(size) / ids.length));
        }
        for (const [, chunk] of text.matchAll(quotedID)) if (!this.chunks.has(chunk)) this.chunks.set(chunk, 0);
        this.chunks.set(id, text.length);
      },
      signal,
    );
    for (const list of lists) {
      if (list.some(id => damaged.has(id))) this.unreadable++;
      for (const id of this.#seams(list)) if (!this.chunks.has(id)) this.chunks.set(id, 0);
      for (const id of list) {
        if (!this.chunks.has(id)) this.chunks.set(id, 0);
        this.#lists.add(id);
      }
    }
  }

  // Takes out every chunk that a snapshot in `keep` mentions. Pieces shared between file lists are read once.
  async #strike(keep: string[], signal?: AbortSignal, report?: Report): Promise<void> {
    const headers = new Set(await this.e.repo.snapshotIDs(signal));
    const lists: string[][] = [];
    await parallel(
      keep,
      8,
      async id => {
        this.#keep.add(id);
        const list = await this.#tree(id, signal);
        if (list) lists.push(list);
        else if (headers.has(id)) throw new UnknownNeedsError(id);
      },
      signal,
    );
    const todo = [...new Set(lists.flat())].filter(id => !this.#struck.has(id));
    let done = 0;
    report?.({ phase: 'reading', done, total: todo.length });
    await parallel(
      todo,
      8,
      async id => {
        let text: string;
        try {
          text = await this.#read(id, signal);
        } catch (error) {
          if (!isLost(error)) throw error;
          throw new UnknownNeedsError(keep.find(tree => this.#trees.get(tree)?.includes(id))!);
        }
        for (const [, chunk] of text.matchAll(quotedID)) this.chunks.delete(chunk);
        this.chunks.delete(id);
        this.#struck.add(id);
        report?.({ phase: 'reading', done: ++done, total: todo.length });
      },
      signal,
    );
    for (const list of lists) for (const id of this.#seams(list)) this.chunks.delete(id);
  }

  // Deletes what was planned. Storage may have changed since, so this looks again once it's locked.
  async run(host: string, signal?: AbortSignal, report?: Report): Promise<void> {
    const { repo } = this.e;
    const manifest = this.e.manifest!;
    const lock = await this.#lock(host, signal);
    try {
      const { targets, keep } = await this.#survey(signal);
      const same = targets.length === this.targets.length && targets.every(id => this.targets.includes(id));
      if (same && [...this.#keep].every(id => keep.includes(id)))
        await this.#strike(
          keep.filter(id => !this.#keep.has(id)),
          signal,
        );
      else {
        const plan = await Deletion.plan(this.e, this.ids, signal);
        this.targets = plan.targets;
        this.unreadable = plan.unreadable;
        this.chunks.clear();
        for (const [id, size] of plan.chunks) this.chunks.set(id, size);
        this.#lists.clear();
        for (const id of plan.#lists) this.#lists.add(id);
      }

      // Older versions of Frost don't look for locks or records, so they mustn't open this storage any more.
      await lock.check(signal);
      await repo.allowDeletion(signal);
      const now = new Date();
      const record = `deletions/${recordTime(now)}-${randomUUID().slice(0, 8)}`;
      await repo.putJSON(record, { host, time: now.toISOString(), snapshots: this.targets }, signal);

      // Until this finishes, the manifest's chunk list can't be trusted.
      const sync = manifest.getMeta<ChunkSync>('chunk_sync');
      await manifest.putMeta('chunk_sync', { ...sync, needed: true });

      await this.#remove(
        this.targets.map(id => 'snapshots/' + id),
        lock,
        signal,
      );
      await this.#forget(manifest);

      const total = this.chunks.size;
      let done = 0;
      const progress = (n: number) => report?.({ phase: 'deleting', done: (done += n), total });
      progress(0);
      const all = [...this.chunks.keys()];
      const data = all.filter(id => !this.#lists.has(id));
      const lists = all.filter(id => this.#lists.has(id));
      await this.#remove(data.map(chunkKey), lock, signal, progress);
      await this.#remove(lists.map(chunkKey), lock, signal, progress);
      await this.#remove(
        this.targets.map(id => 'trees/' + id),
        lock,
        signal,
      );

      const kept = manifest.chunkIDs().filter(id => !this.chunks.has(id));
      const bad = sync?.bad?.filter(id => !this.chunks.has(id));
      const seen = manifest.getMeta<string[]>('deletions_seen') ?? [];
      await manifest.batch(tx => {
        tx.replaceChunks(kept);
        tx.putMeta('chunk_sync', sync ? { ...sync, ...(bad ? { bad } : {}) } : null);
        tx.putMeta('deletions_seen', [...seen, record]);
      });
      this.finished = true;
      await this.#dropOldRecords(now, signal);
    } finally {
      await lock.release();
    }
  }

  // Locks the storage. A full disk can refuse even that, so the headers go first to make room. Without its header a
  // snapshot is out of the list, and nothing another computer needs is touched.
  async #lock(host: string, signal?: AbortSignal): Promise<StorageLock> {
    const acquire = async () =>
      StorageLock.acquire(this.e.repo, 'delete', { owner: await lockOwner(this.e.manifest!), host, signal });
    try {
      return await acquire();
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof LockConflict || error instanceof APIError || !(await this.#full(signal))) throw error;
    }
    for (const id of this.ids) await this.e.repo.backend.delete('snapshots/' + id, signal);
    await this.#forget(this.e.manifest!);
    try {
      return await acquire();
    } catch (error) {
      throw new Error(
        "the storage is full, so Frost couldn't free the snapshots' data. They're off the list. Free a little space there and run the same command again: " +
          errorMessage(error),
        { cause: error },
      );
    }
  }

  async #full(signal?: AbortSignal): Promise<boolean> {
    try {
      const usage = await this.e.repo.backend.usage?.(signal);
      return !!usage?.quota && !usage.readOnly && usage.quota - usage.used < usage.quota * 0.05;
    } catch {
      return false;
    }
  }

  // Deletes objects in batches, checking the lock before each one.
  async #remove(keys: string[], lock: StorageLock, signal?: AbortSignal, done?: (n: number) => void): Promise<void> {
    for (let i = 0; i < keys.length; i += 128) {
      await lock.check(signal);
      const batch = keys.slice(i, i + 128);
      await parallel(batch, 8, key => lock.delete(key, signal), signal);
      done?.(batch.length);
    }
  }

  // Takes the deleted snapshots out of the manifest.
  async #forget(manifest: Manifest): Promise<void> {
    const gone = new Set(this.targets);
    const last = manifest.getMeta<{ id: string } | null>('last_saved');
    await manifest.batch(tx => {
      tx.setSnapshots([...manifest.snapshots().values()].filter(s => !gone.has(s.id)));
      if (last && gone.has(last.id)) tx.putMeta('last_saved', null);
    });
  }

  // Removes old records. Every tree they name is gone, because this deletion finished any that were left.
  async #dropOldRecords(now: Date, signal?: AbortSignal): Promise<void> {
    const limit = 'deletions/' + recordTime(new Date(now.getTime() - recordDays * 86400e3));
    for (const key of await listDeletions(this.e.repo, signal))
      if (key < limit) await this.e.repo.backend.delete(key, signal);
  }
}

// Retention

// Says how many daily, weekly and monthly snapshots to keep. All zeros keep everything.
export interface KeepRule {
  daily: number;
  weekly: number;
  monthly: number;
}

export const keepsAll = (rule: KeepRule): boolean => !rule.daily && !rule.weekly && !rule.monthly;

// Picks the snapshots a rule no longer keeps. It keeps the newest snapshot of each of the last `daily` days that have
// one, and likewise for weeks, which start on Monday, and months. Everything from the last 24 hours stays, and so does
// the newest snapshot. Snapshots of different folders don't replace each other, so each set of folders is counted on
// its own.
export function expired(snapshots: Snapshot[], own: string[], rule: KeepRule, now = new Date()): Snapshot[] {
  if (keepsAll(rule)) return [];
  const groups = new Map<string, Snapshot[]>();
  for (const s of snapshots) {
    if (!own.some(name => sameHost(name, s.host))) continue;
    const folders = JSON.stringify([...s.paths].sort());
    groups.set(folders, [...(groups.get(folders) ?? []), s]);
  }
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const periods: [number, (d: Date) => string][] = [
    [rule.daily, day],
    [rule.weekly, d => day(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)))],
    [rule.monthly, d => `${d.getFullYear()}-${d.getMonth()}`],
  ];
  const result: Snapshot[] = [];
  for (const group of groups.values()) {
    group.sort(newestFirst);
    const keep = new Set([group[0], ...group.filter(s => now.getTime() - Date.parse(s.time) < 86400e3)]);
    for (const [count, name] of periods) {
      const seen = new Set<string>();
      for (const s of group) {
        const period = name(new Date(s.time));
        if (seen.has(period)) continue;
        if (seen.size >= count) break;
        seen.add(period);
        keep.add(s);
      }
    }
    result.push(...group.filter(s => !keep.has(s)));
  }
  return result;
}
