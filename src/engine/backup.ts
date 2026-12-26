// Backup walks the configured folders, chunks changed files, uploads new chunks and saves a snapshot. The manifest lets
// it skip unchanged files and known chunks, and records what each run did.
//
// A run goes in five steps, each a method of BackupRun below:
//
//   1. Refresh the manifest's chunk list from storage when it's due.
//   2. Walk every folder, reading changed files into chunks and uploading new ones in the background.
//   3. Read again the files that changed while they were read, or keep their previous copies.
//   4. Compare the finished file list with the last saved snapshot, and stop there for an unchanged one.
//   5. Save the snapshot, then record the run in the manifest, even after a failure.

import {
  constants,
  type BigIntStats,
  lstatSync,
  readdirSync,
  readlinkSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
} from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { chunksFromReader, newTable, split, minSize, maxSize, type Table } from '../core/chunker.js';
import { errorCode, errorMessage } from '../core/errors.js';
import { LockConflict, StorageLock } from '../core/locks.js';
import type { FileEntry as KnownFile, Manifest } from '../core/manifest.js';
import { SaveSnapshotError } from '../core/repo.js';
import { newID, compare, sameHost, timeValue } from '../core/snapshot.js';
import { location } from '../core/storage.js';
import { refuseDatalessReads } from '../platform/dataless.js';
import { lockOwner, newDeletions } from './delete.js';
import { listDigest, countChanges } from './changes.js';
import { Excluder, slash } from './exclude.js';
import { isPartial } from './restore.js';
import {
  emptyChanges,
  type EngineLike,
  type BackupOptions,
  type BackupResult,
  type File,
  type LastRun,
  type PlannedFile,
  type Snapshot,
  type Tree,
} from './types.js';

// Records in the manifest

// Records when and where the manifest's chunk list was last checked against storage. Verification sets `needed` when it
// finds a chunk missing or damaged, and keeps those IDs in `bad` until a good copy is stored again.
export interface ChunkSync {
  time: string;
  where: string;
  needed?: boolean;
  bad?: string[];
}

// Names the computer Frost is running on, as its snapshots do. A renamed computer also answers to the name on the last
// snapshot it saved, so its backups stay its own until the next one is saved under the new name.
export function ownHosts(manifest: Manifest, hostname: string): string[] {
  const id = manifest.getMeta<LastSaved>('last_saved')?.id ?? manifest.getMeta<LastRun>('last_backup')?.snapshot_id;
  const saved = id ? manifest.snapshots().get(id)?.host : undefined;
  return saved && !sameHost(saved, hostname) ? [hostname, saved] : [hostname];
}

// Records what the manifest remembers about the last saved snapshot, so the next backup can tell whether anything
// changed.
interface LastSaved {
  id: string;
  paths: string[];
  digest: string;
  entries: string;
}

// The manifest's chunk list

// Represents the storage location, followed by the storage behind it for a backend that reports one, such as the drive
// mounted at a path. A copy of the repository on another drive at the same path is then somewhere else.
async function syncWhere(e: EngineLike, signal?: AbortSignal): Promise<string> {
  const identity = await e.repo.backend.identity?.(signal);
  return location(e.repo.backend) + (identity ? '#' + identity : '');
}

// Backup trusts the manifest's chunk list for up to seven days, and only at the storage location where it was checked.
// A chunk that verification found missing, an empty list or a bad timestamp also forces a sync.
export async function syncDue(e: EngineLike, signal?: AbortSignal): Promise<boolean> {
  const m = e.manifest!;
  const s = m.getMeta<ChunkSync>('chunk_sync');
  if (!s || s.needed || !m.anyChunks() || s.where !== (await syncWhere(e, signal))) return true;
  const age = Date.now() - Date.parse(s.time);
  return !Number.isFinite(age) || age < 0 || age > 7 * 24 * 3600_000;
}

// Replaces the manifest's chunk list with a listing of storage. Chunks known to be bad there are left out, so a backup
// that still has their contents uploads them again. `deletions` lists the deletion records this listing is known to come
// after. Only a backup can pass it, because its lock keeps deletions out.
export async function syncChunks(e: EngineLike, signal?: AbortSignal, deletions?: string[]): Promise<void> {
  const where = await syncWhere(e, signal);
  const last = e.manifest!.getMeta<ChunkSync>('chunk_sync');
  const bad = new Set(last?.where === where ? last.bad : []);
  const ids = (await e.repo.chunkIDs(signal)).filter(id => !bad.has(id));
  signal?.throwIfAborted();
  await e.manifest!.batch(tx => {
    tx.replaceChunks(ids);
    tx.putMeta('chunk_sync', { time: new Date().toISOString(), where, ...(bad.size ? { bad: [...bad] } : {}) });
    if (deletions) tx.putMeta('deletions_seen', deletions);
  });
}

// File helpers

// Caches the formatted mtime of the last second and its date string. Files in one folder often share a second.
let lastSecond: bigint | undefined;
let lastDate = '';

// The furthest time from 1970 that a date can hold, in seconds. Some filesystems store times beyond it.
const furthest = 8_640_000_000_000n;

// Formats a nanosecond modification time in UTC, with trailing zeros trimmed from the fraction. Times before 1970 round
// the seconds down so the fraction stays positive. A time no date can hold becomes the furthest one that can.
export function mtime(s: BigIntStats): string {
  let seconds = s.mtimeNs / 1_000_000_000n;
  let nanos = s.mtimeNs % 1_000_000_000n;
  if (nanos < 0) {
    seconds--;
    nanos += 1_000_000_000n;
  }
  if (seconds >= furthest || seconds < -furthest) {
    seconds = seconds < 0 ? -furthest : furthest;
    nanos = 0n;
  }

  if (seconds !== lastSecond) {
    const iso = new Date(Number(seconds * 1000n)).toISOString();
    lastDate = iso.slice(0, -5);
    lastSecond = seconds;
  }
  if (!nanos) return lastDate + 'Z';
  let frac = String(nanos).padStart(9, '0');
  let end = frac.length;
  while (frac.charCodeAt(end - 1) === 48) end--;
  frac = frac.slice(0, end);
  return lastDate + '.' + frac + 'Z';
}

// Joins a folder and a name from readdir. The folder is already normalised and the name has no separators, so plain
// concatenation gives what path.join would, without its cost on Windows.
function childPath(folder: string, name: string): string {
  return folder.endsWith(path.sep) ? folder + name : folder + path.sep + name;
}

// Confirms the same device and inode, so a path still names the file that was opened.
function same(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

// Opens a file for reading. O_NOFOLLOW refuses a path that became a link after the walk; Windows has no such flag.
const readFlags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW);

// Windows stats are slow and run in parallel on libuv's thread pool. Elsewhere a synchronous lstat is several times
// cheaper than a round trip through the pool.
const parallelStat = process.platform === 'win32';

// Explains why a file or folder couldn't be read. With downloads refused, a read of one that's only in iCloud fails
// with EDEADLK (11), which Node reports as an unknown system error. Node's read errors don't name the file, so `named`
// puts the path in front.
function unreadable(p: string, err: unknown, named = true): string {
  const icloud = process.platform === 'darwin' && (err as NodeJS.ErrnoException)?.errno === -11;
  if (!icloud) return errorMessage(err);
  return named
    ? p + ' resides in iCloud storage only and was not downloaded.'
    : 'file resides in iCloud storage only and was not downloaded.';
}

// Thrown when a file changes while it's read. The file gets one more try after the walk.
class Changed extends Error {
  constructor(p: string) {
    super('file changed while reading ' + p);
  }
}

// Running a backup

export async function backup(e: EngineLike, opts: BackupOptions, signal?: AbortSignal): Promise<BackupResult> {
  if (!e.manifest) throw new Error('backup needs a manifest');
  if (!opts.paths.length) throw new Error('nothing to back up: no paths configured');
  if (opts.paths.some(p => !p.trim())) throw new Error("backup paths can't contain an empty entry");
  const excluder = new Excluder(opts.exclude ?? []);

  // Reading a file that's only in iCloud would download it, so those reads fail instead.
  refuseDatalessReads();
  return new BackupRun(e, e.manifest, excluder, opts, signal).run();
}

// Represents one backup run, holding the state shared across its steps.
class BackupRun {
  readonly snap: Snapshot;
  readonly res: BackupResult;
  readonly tree: Tree = { files: [] };

  // The key seeds the chunker's gear table, so known files don't have a public pattern of cut points. Large files share
  // one read buffer, because files are read one at a time.
  readonly table: Table;
  chunkBuffer?: Buffer<ArrayBuffer>;

  // `pending` holds chunk IDs counted as new in this run, `done` holds uploaded chunks not yet in the manifest and
  // `fileEntries` holds file metadata that differs from the manifest's.
  readonly pending = new Set<string>();
  readonly done = new Map<string, number>();
  readonly fileEntries = new Map<string, KnownFile>();

  // Uploads run in the background. The first failure is kept and thrown at the next point that checks it.
  readonly active = new Set<Promise<void>>();
  activeBytes = 0;
  uploadFailure: unknown;

  // `visited` stops overlapping backup paths from being walked twice, and `walked` paces the walk's breaks for other
  // work. `unseen` holds excluded items and folders that couldn't be read, whose files may still exist. `retry` holds
  // files that changed while they were read.
  readonly visited = new Set<string>();
  readonly unseen = new Set<string>();
  walked = 0;
  readonly retry: { p: string; f: File }[] = [];

  // Keeps deletions on other computers out of the storage until the snapshot is saved. Storage that's full or read-only
  // refuses the lock, which only matters once there's a snapshot to save.
  lock?: StorageLock;
  lockFailure: unknown;

  constructor(
    readonly e: EngineLike,
    readonly manifest: Manifest,
    readonly excluder: Excluder,
    readonly opts: BackupOptions,
    readonly signal?: AbortSignal,
  ) {
    this.snap = {
      id: newID(),
      time: new Date().toISOString(),
      host: opts.host || os.hostname(),
      paths: [],
      stats: { files: 0, dirs: 0, bytes: 0, new_chunks: 0, new_bytes: 0, uploaded_bytes: 0 },
      warnings: [],
      kept: [],
      missing: [],
    };
    this.res = { snapshot: this.snap, unchanged: false, compared: false, changes: emptyChanges(), planned: [] };
    this.table = newTable(e.repo.key.chunkerSeed());
  }

  // Runs the steps in order. Whatever happens, the run is recorded in the manifest at the end.
  async run(): Promise<BackupResult> {
    let failure: unknown;
    let saved: LastSaved | undefined;
    let rememberFiles = false;
    try {
      if (!this.opts.dryRun) await this.lockStorage();
      const deletions = await newDeletions(this.e, this.signal);
      if (deletions || (await syncDue(this.e, this.signal))) {
        try {
          await syncChunks(this.e, this.signal, this.lock && deletions);
        } catch (err) {
          throw new Error('reading repository chunk list: ' + errorMessage(err), { cause: err });
        }
      }
      await this.walkRoots();
      await this.retryChanged();
      await this.finishWalk();

      const { digest, entries } = await this.compareWithLast();
      if (this.opts.dryRun) return this.res;
      if (!this.res.unchanged) saved = await this.save(digest, entries);
      rememberFiles = true;
      return this.res;
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      // The error that stopped the run says more than one from recording it.
      try {
        await this.record(failure, saved, rememberFiles);
      } catch (err) {
        if (!failure) throw err;
      } finally {
        await this.lock?.release();
      }
    }
  }

  async lockStorage(): Promise<void> {
    try {
      this.lock = await StorageLock.acquire(this.e.repo, 'backup', {
        owner: await lockOwner(this.manifest),
        host: this.snap.host,
        wait: this.opts.lockWait,
        signal: this.signal,
      });
    } catch (err) {
      this.signal?.throwIfAborted();
      if (err instanceof LockConflict) throw err;
      this.lockFailure = err;
    }
  }

  // Stops the run once it's cancelled or an upload has failed.
  throwIfStopped(): void {
    this.signal?.throwIfAborted();
    if (this.uploadFailure) throw this.uploadFailure;
  }

  // 2. Walking

  // Walks each backup path. A missing one is recorded in the snapshot header instead of failing the backup.
  async walkRoots(): Promise<void> {
    for (const root of this.opts.paths) {
      const abs = path.resolve(root);
      try {
        lstatSync(abs);
      } catch (err) {
        if (errorCode(err) === 'ENOENT') {
          this.snap.missing!.push(slash(abs));
          continue;
        }
        throw err;
      }
      this.snap.paths.push(slash(abs));
      await this.walk(abs, abs);
    }
  }

  // Walks one path depth first. `found` carries the stat, or the error, from the parent's batch.
  async walk(p: string, root: string, found?: { stat?: BigIntStats; error?: unknown }): Promise<void> {
    // Gives uploads and timers a turn during long walks.
    if (++this.walked % 32 === 0) await yieldIO();
    this.throwIfStopped();
    if (this.visited.has(p)) return;

    // A root that can't be read fails the backup. Anything below it only adds a warning.
    let st: BigIntStats;
    try {
      if (found && !found.stat) throw found.error;
      st = found?.stat ?? lstatSync(p, { bigint: true });
    } catch (err) {
      if (p === root) throw new Error(`can't read ${root}: ${errorMessage(err)}`, { cause: err });
      this.unseen.add(slash(p));
      this.warn(errorMessage(err));
      return;
    }

    // Excludes and restore partial files are skipped below a root, never the root itself.
    if (p !== root && ((st.isFile() && isPartial(path.basename(p))) || this.excluder.match(p))) {
      this.unseen.add(slash(p));
      return;
    }
    this.visited.add(p);
    const f: File = {
      path: slash(p),
      type: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file',
      mode: Number(st.mode & 0o777n),
      mtime: mtime(st),
    };

    // Sockets, devices and pipes match none of these branches and are skipped.
    if (st.isDirectory()) await this.walkFolder(p, root, f);
    else if (st.isSymbolicLink()) {
      // Links are recorded with their target and never followed.
      try {
        f.target = slash(readlinkSync(p));
        this.tree.files.push(f);
      } catch (err) {
        this.warn(errorMessage(err));
      }
    } else if (st.isFile()) {
      f.size = Number(st.size);
      try {
        this.add(p, f, await this.readFile(p, f));
      } catch (err) {
        // Cancellation and upload failures end the backup. A changed file is retried after the walk, and any other
        // error skips it with a warning.
        this.throwIfStopped();
        if (err instanceof Changed) this.retry.push({ p, f });
        else this.warn(unreadable(p, err));
      }
    }
  }

  // Records a folder, then stats its children 32 at a time and walks them in sorted order.
  async walkFolder(p: string, root: string, f: File): Promise<void> {
    let entries: string[];
    try {
      entries = readdirSync(p);
    } catch (err) {
      if (p === root) throw new Error(`can't read ${root}: ${unreadable(p, err, false)}`, { cause: err });
      this.unseen.add(f.path);
      this.warn(unreadable(p, err));
      return;
    }
    this.snap.stats.dirs++;
    this.tree.files.push(f);
    entries.sort(compare);

    const stat = (child: string) => {
      try {
        return { child, found: { stat: lstatSync(child, { bigint: true }) } };
      } catch (error) {
        return { child, found: { error } };
      }
    };
    const statAsync = async (child: string) => {
      try {
        return { child, found: { stat: await lstat(child, { bigint: true }) } };
      } catch (error) {
        return { child, found: { error } };
      }
    };

    for (let i = 0; i < entries.length; i += 32) {
      this.signal?.throwIfAborted();
      const children = entries.slice(i, i + 32).map(name => childPath(p, name));
      const batch = parallelStat ? await Promise.all(children.map(statAsync)) : children.map(stat);
      for (const entry of batch) await this.walk(entry.child, root, entry.found);
    }
  }

  // 3. Files that changed while they were read

  // Reads each changed file once more. If one is still changing, Frost keeps its previous clean copy or skips it with a
  // warning when there's no earlier copy.
  async retryChanged(): Promise<void> {
    for (const { p, f: was } of this.retry) {
      this.signal?.throwIfAborted();
      let st: BigIntStats;
      try {
        st = await lstat(p, { bigint: true });
      } catch (err) {
        this.warn(errorMessage(err));
        continue;
      }
      if (!st.isFile()) {
        this.warn(p + ' stopped being a regular file during the backup');
        continue;
      }
      const f = {
        ...was,
        size: Number(st.size),
        mtime: mtime(st),
        mode: Number(st.mode & 0o777n),
        chunks: [] as string[],
      };
      try {
        this.add(p, f, await this.readFile(p, f));
      } catch (err) {
        this.throwIfStopped();
        if (!(err instanceof Changed)) {
          this.warn(unreadable(p, err));
          continue;
        }
        const prev = this.manifest.file(f.path);
        if (prev && (!prev.size || prev.chunks.length) && this.manifest.hasChunks(prev.chunks)) {
          f.size = prev.size;
          f.mtime = prev.mtime;
          f.chunks = prev.chunks;
          this.snap.stats.kept = (this.snap.stats.kept ?? 0) + 1;
          if (this.snap.kept!.length < 100) this.snap.kept!.push(f.path);
          this.add(p, f, { path: f.path, size: f.size, newBytes: 0 });
        } else this.warn(p + ' changed continuously during reading and lacks a prior backup version; skipped');
      }
    }
  }

  // Waits for every upload, which must succeed before the file list is compared or saved, then sorts the list.
  async finishWalk(): Promise<void> {
    await Promise.all(this.active);
    if (this.uploadFailure) throw this.uploadFailure;
    this.signal?.throwIfAborted();
    if (!this.snap.paths.length)
      throw new Error('none of the folders to back up were found: ' + this.snap.missing!.join(', '));
    this.snap.stats.new_chunks = this.pending.size;
    this.tree.files.sort((a, b) => compare(a.path, b.path));
  }

  // 4. Comparing with the last snapshot

  // Only the complete SHA-256 file-list digest can decide that nothing changed. A skip also needs the recorded snapshot
  // to be the newest known and still present. Anything uncertain saves a snapshot. Equal digests mean equal entries, so
  // the stored entries are reused instead of building new ones.
  async compareWithLast(): Promise<{ digest: string; entries: string }> {
    const list = listDigest(this.snap.paths, this.tree);
    const digest = list.digest;
    const last = this.manifest.getMeta<LastSaved>('last_saved');
    const entries = last?.digest === digest ? last.entries : list.entries;
    if (!last || JSON.stringify(last.paths) !== JSON.stringify(this.snap.paths)) return { digest, entries };

    this.res.compared = true;
    this.res.changes = countChanges(last.entries, entries);
    const known = this.manifest.snapshots();
    const prev = known.get(last.id);
    if (last.digest === digest && prev && ![...known.values()].some(s => timeValue(s.time) > timeValue(prev.time))) {
      try {
        await this.e.repo.loadSnapshot(last.id, this.signal);
        this.res.unchanged = true;
        this.snap.id = prev.id;
        this.snap.time = prev.time;
      } catch {
        this.signal?.throwIfAborted();
      }
    }
    return { digest, entries };
  }

  // 5. Saving and recording

  // Saves the snapshot, as long as no deletion could have run since the chunk list was checked. Chunks uploaded before a
  // failure are still recorded.
  async save(digest: string, entries: string): Promise<LastSaved> {
    try {
      const uploaded = await this.e.repo.saveSnapshot(
        this.snap,
        this.tree,
        id => this.manifest.hasChunk(id) || this.done.has(id),
        this.signal,
        async () => {
          if (!this.lock) throw this.lockFailure;
          await this.lock.check(this.signal);
        },
      );
      for (const [id, size] of uploaded) this.done.set(id, size);
    } catch (err) {
      if (err instanceof SaveSnapshotError) for (const [id, size] of err.uploaded) this.done.set(id, size);
      throw err;
    }
    return { id: this.snap.id, paths: this.snap.paths, digest, entries };
  }

  // Records the run in one manifest transaction, even after a failure. Uploaded chunks are always recorded, so the next
  // run can reuse them; file entries and the snapshot are recorded only after success.
  async record(failure: unknown, saved: LastSaved | undefined, rememberFiles: boolean): Promise<void> {
    await Promise.all(this.active);
    if (this.opts.dryRun) return;
    const snap = this.snap;
    const run: LastRun = {
      time: new Date().toISOString(),
      snapshot_id: failure ? undefined : snap.id,
      unchanged: this.res.unchanged || undefined,
      skipped: snap.stats.skipped,
      kept: snap.stats.kept,
      missing: snap.missing?.length ? snap.missing : undefined,
      error: failure ? errorMessage(failure) : undefined,
    };
    // A bad chunk is good again once this run has stored a new copy. After a sync, only an upload puts it back on the
    // manifest's list.
    const sync = this.manifest.getMeta<ChunkSync>('chunk_sync');
    const bad = sync?.bad?.filter(id => !this.manifest.hasChunk(id) && !this.done.has(id));
    const repaired = !sync?.needed && bad?.length !== sync?.bad?.length;

    await this.manifest.batch(tx => {
      tx.addChunks(this.done);
      if (repaired) tx.putMeta('chunk_sync', { ...sync, bad });
      if (rememberFiles) {
        tx.putFiles(this.fileEntries);
        if (!this.res.unchanged) tx.removeFiles(this.deletedFiles());
      }
      if (saved) {
        tx.putSnapshot(snap);
        tx.putMeta('last_saved', saved);
      }
      tx.putMeta('last_backup', run);
    });
  }

  // Lists files the manifest remembers that this run would have found if they still existed. Without this, the manifest
  // would grow with every file that ever was.
  deletedFiles(): string[] {
    const roots = this.snap.paths.map(p => p.replace(/\/$/, '') + '/');
    const native = process.platform === 'win32' ? (p: string) => p.replaceAll('/', '\\') : (p: string) => p;
    const hidden = (p: string) => {
      for (let q = p; ; q = path.posix.dirname(q)) {
        if (this.unseen.has(q)) return true;
        if (path.posix.dirname(q) === q) return false;
      }
    };
    return [...this.manifest.sources()].filter(
      p => !this.visited.has(native(p)) && roots.some(root => p.startsWith(root)) && !hidden(p),
    );
  }

  // Reading files

  // Chunks one file into `f` and queues its new chunks. Throws Changed if the file changes while it's read.
  async readFile(p: string, f: File): Promise<PlannedFile> {
    const planned = { path: f.path, size: f.size ?? 0, newBytes: 0 };
    const prev = this.manifest.file(f.path);

    // Reuses the manifest's chunk list without opening the file when the size and modification time match and every
    // chunk is known.
    if (
      prev &&
      prev.size === (f.size ?? 0) &&
      (!f.size || prev.chunks.length) &&
      prev.mtime === f.mtime &&
      this.manifest.hasChunks(prev.chunks)
    ) {
      f.chunks = prev.chunks;
      return planned;
    }
    if ((f.size ?? 0) <= minSize) await this.readSmall(p, f, planned);
    else await this.readLarge(p, f, planned);
    this.rememberEntry(f, prev);
    return planned;
  }

  // A file no bigger than the minimum chunk size is at most one chunk, so it's read synchronously into one buffer.
  async readSmall(p: string, f: File, planned: PlannedFile): Promise<void> {
    const fd = openSync(p, readFlags);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile()) throw new Error(p + " isn't a regular file any more");
      if (before.size > BigInt(minSize)) throw new Changed(p);
      f.size = Number(before.size);
      f.mtime = mtime(before);
      f.mode = Number(before.mode & 0o777n);
      f.chunks = [];
      planned.size = f.size;

      // Reading one byte past the recorded size shows whether the file grew.
      const buffer = Buffer.allocUnsafe(f.size + 1);
      let read = 0;
      while (read < buffer.length) {
        this.signal?.throwIfAborted();
        const n = readSync(fd, buffer, read, buffer.length - read, null);
        if (!n) break;
        read += n;
      }
      if (read > f.size) throw new Changed(p);

      for (const data of split(buffer.subarray(0, read), this.table)) {
        this.throwIfStopped();
        await this.addChunk(p, f, planned, this.e.repo.key.chunkID(data), data, false);
      }

      // Checks the open handle and the directory entry after reading. A change that keeps the file's identity, size and
      // modification time can still get past this.
      const after = fstatSync(fd, { bigint: true });
      const current = lstatSync(p, { bigint: true });
      if (read !== f.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || !same(before, current))
        throw new Changed(p);
    } finally {
      closeSync(fd);
    }
  }

  // Larger files stream through FastCDC, with the same checks as readSmall.
  async readLarge(p: string, f: File, planned: PlannedFile): Promise<void> {
    const fh = await open(p, readFlags);
    try {
      const before = await fh.stat({ bigint: true });
      if (!before.isFile()) throw new Error(p + " isn't a regular file any more");
      if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('file is too large: ' + p);
      f.size = Number(before.size);
      f.mtime = mtime(before);
      f.mode = Number(before.mode & 0o777n);
      f.chunks = [];
      planned.size = f.size;

      // Crypto workers compute chunk IDs while this loop cuts the next chunks, and results are handled in file order,
      // up to four chunks behind. chunksFromReader yields fresh copies that nothing else holds, so they can be handed
      // to workers and on to the upload queue.
      const hashing: Promise<{ id: string; data: Buffer }>[] = [];
      const take = async () => {
        const { id, data } = await hashing.shift()!;
        this.throwIfStopped();
        await this.addChunk(p, f, planned, id, data, true);
      };

      let read = 0;
      for await (const data of chunksFromReader(
        fh,
        this.table,
        (this.chunkBuffer ??= Buffer.allocUnsafe(maxSize * 2)),
      )) {
        this.throwIfStopped();
        read += data.length;
        if (read > f.size) throw new Changed(p);
        const job = this.e.repo.key.ownedChunkID(data);
        // A job left behind by an error mustn't become an unhandled rejection.
        job.catch(() => {});
        hashing.push(job);
        if (hashing.length >= 4) await take();
      }
      while (hashing.length) await take();

      const after = await fh.stat({ bigint: true });
      const current = await lstat(p, { bigint: true });
      if (read !== f.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || !same(before, current))
        throw new Changed(p);
    } finally {
      await fh.close();
    }
  }

  // Adds a chunk to the file's list. Chunks already stored or queued in this run aren't uploaded again. An owned chunk
  // is a fresh copy the upload may take over.
  async addChunk(p: string, f: File, planned: PlannedFile, id: string, data: Buffer, owned: boolean): Promise<void> {
    f.chunks!.push(id);
    if (this.e.chunkRead) await this.e.chunkRead(p);
    if (this.manifest.hasChunk(id) || this.pending.has(id)) return;
    this.pending.add(id);
    this.snap.stats.new_bytes += data.length;
    planned.newBytes += data.length;
    if (!this.opts.dryRun) await this.queue(id, data, owned);
  }

  // Keeps a file's new metadata for the manifest. Only entries that differ from the manifest's are written back.
  rememberEntry(f: File, prev: KnownFile | undefined): void {
    if (this.opts.dryRun) return;
    const entry = { size: f.size!, mtime: f.mtime, chunks: f.chunks! };
    if (
      !prev ||
      prev.size !== entry.size ||
      prev.mtime !== entry.mtime ||
      JSON.stringify(prev.chunks) !== JSON.stringify(entry.chunks)
    )
      this.fileEntries.set(f.path, entry);
  }

  // Uploading

  // Decides whether an upload can start now. The configured number always can. Small chunks spend their time waiting for
  // storage to answer, so up to twice as many run while they hold no more than 4 MiB between them.
  hasRoom(size: number): boolean {
    const most = this.e.uploaders > 0 ? this.e.uploaders : 4;
    return this.active.size < most || (this.active.size < most * 2 && this.activeBytes + size <= 4 << 20);
  }

  // Starts an upload once there's room for it. Uploaded IDs are recorded in the manifest in batches of 64. An owned
  // chunk may move to a crypto worker and be detached, so its size is taken first.
  async queue(id: string, data: Buffer, owned: boolean): Promise<void> {
    this.throwIfStopped();
    const size = data.length;
    while (!this.hasRoom(size)) {
      await Promise.race(this.active);
      this.throwIfStopped();
    }
    const repo = this.e.repo;
    const task: Promise<void> = (
      owned ? repo.putOwnedChunk(id, data, this.signal) : repo.putChunk(id, data, this.signal)
    )
      .then(async sent => {
        this.done.set(id, size);
        this.snap.stats.uploaded_bytes += sent;
        if (this.done.size >= 64) await this.flush();
      })
      .catch(err => {
        this.uploadFailure ??= new Error('upload failed: ' + errorMessage(err), { cause: err });
      })
      .finally(() => {
        this.active.delete(task);
        this.activeBytes -= size;
      });
    this.active.add(task);
    this.activeBytes += size;
  }

  // Records the uploaded chunks so far in the manifest.
  async flush(): Promise<void> {
    if (!this.done.size) return;
    const batch = new Map(this.done);
    this.done.clear();
    await this.manifest.addChunks(batch);
  }

  // The snapshot

  // Adds a backed-up file to the tree and reports progress.
  add(p: string, f: File, planned: PlannedFile): void {
    const stats = this.snap.stats;
    if (planned.newBytes) this.res.planned.push(planned);
    stats.files++;
    stats.bytes += f.size ?? 0;
    this.tree.files.push(f);
    this.opts.progress?.({
      path: p,
      files: stats.files,
      bytes: stats.bytes,
      newBytes: stats.new_bytes,
      uploadedBytes: stats.uploaded_bytes,
    });
  }

  // Counts a skipped item. The snapshot header keeps the first 100 warnings and the full count.
  warn(text: string): void {
    this.snap.stats.skipped = (this.snap.stats.skipped ?? 0) + 1;
    if (this.snap.warnings!.length < 100) this.snap.warnings!.push(text);
  }
}
