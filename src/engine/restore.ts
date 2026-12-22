// Restore writes a snapshot's files back in place or into a target folder. Each regular file is written to a partial
// file beside its destination and renamed into place, so restores are atomic per file. All filesystem work goes through
// retained directory handles from `fs-root`.
//
// A run goes in these steps, each a method of `RestoreRun` below:
//
//   1. Load the file list, select the files and check every destination before writing anything.
//   2. Open the target. A new restore folder gets a locked marker, so only the same restore can resume in it.
//   3. Unless the target is new, check what's already there. Complete files are skipped, and partial files keep their
//      matching leading chunks.
//   4. Download the missing chunks in order, finishing each file as its last chunk arrives. A file whose chunk storage
//      has lost is left out, and the rest carry on.
//   5. Create symlinks, leaving out any this system refuses, then apply folder modes and times, deepest first.

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setImmediate as yieldIO } from 'node:timers/promises';
import { chunks, newTable, type Table } from '../core/chunker.js';
import { parseID } from '../core/crypto.js';
import { errorCode, errorMessage, lockBusy } from '../core/errors.js';
import { ChunkError, isLost } from '../core/repo.js';
import { safeRel, restoreRel, short, isRoot, timeValue, compare } from '../core/snapshot.js';
import {
  directory,
  existing,
  openRoot,
  readAll,
  sameFile,
  type RootDirectory,
  type RootFile,
  type RootStat,
} from '../platform/fs-root.js';
import { slash } from './exclude.js';
import type { EngineLike, File, RestoreOptions, RestoreResult, RestoreProgress } from './types.js';

// Markers and partial files

// A new restore folder holds this locked marker until the restore completes.
const marker = '.frost-restore';

// Reading and later reusing a file must refer to the same unchanged contents, including writes whose modification time
// was put back. Access time and permission changes don't establish content equality.
function sameContents(a: RootStat, b: RootStat): boolean {
  return (
    sameFile(a, b) && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
  );
}

// The partial file's name depends only on the snapshot and path, so an interrupted restore finds it again.
export const partialName = (id: string, p: string): string =>
  '.frost-partial-' +
  createHash('sha256')
    .update(id + '\0' + p)
    .digest('hex')
    .slice(0, 16);

// Backup skips partial files.
export const isPartial = (name: string): boolean => /^\.frost-partial-[a-f0-9]{16}$/.test(name);

// What to try for items a restore left out, as the CLI and the browser word it.
export const skippedHint = 'Another snapshot may still have a good copy. Everything else was restored and checked.';

export const restoreFolderName = (id: string): string => 'frost-restore-' + short(id);

// The marker records the snapshot and selection, so only the same restore can resume in that folder.
const markerText = (id: string, include: string[]) =>
  JSON.stringify({ snapshot: id, ...(include.length ? { include: [...include].sort(compare) } : {}) });

// Locks a marker or partial file. If it's already locked, another restore is using it.
function lockFile(file: RootFile): void {
  try {
    file.lock();
  } catch (error) {
    if (lockBusy(error))
      throw Object.assign(new Error('another restore is using it', { cause: error }), { code: 'EBUSY' });
    throw error;
  }
}

// Destinations

// Picks the first `frost-restore-<id>` name in `parent` that's either unused or holds a matching marker, in which case
// the restore resumes there.
export async function newRestoreFolder(
  parent: string,
  id: string,
  include: string[] = [],
): Promise<{ dir: string; resume: boolean }> {
  const base = restoreFolderName(id);
  const root = await openRoot(parent, { trustedFinalLink: true });
  try {
    for (let n = 0; n < 10000; n++) {
      const name = base + (n ? '-' + n : '');
      const dir = path.join(parent, name);
      const info = existing(root, name);
      if (!info) return { dir, resume: false };
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      let folder: RootDirectory | undefined;
      let file: RootFile | undefined;
      try {
        folder = root.openDirectory(name);
        const stat = existing(folder, marker);
        if (!stat?.isFile() || stat.isSymbolicLink()) continue;
        file = folder.open(marker, { read: true, write: true });
        lockFile(file);
        if (JSON.stringify(JSON.parse(readAll(file, 1 << 20).toString())) === markerText(id, include))
          return { dir, resume: true };
      } catch {
        // A locked or unreadable marker belongs to another restore, so try the next name.
      } finally {
        file?.close();
        folder?.close();
      }
    }
    throw new Error('no unused restore folder found beside ' + path.join(parent, base));
  } finally {
    root.close();
  }
}

// Picks a restore folder in `base`, the folder that holds the whole selection. A probe folder checks that `base` is
// writable first.
export async function besideFolder(
  base: string,
  id: string,
  include: string[] = [],
): Promise<{ dir: string; resume: boolean }> {
  if (!base) throw new Error('the selected paths span across multiple drive volumes');
  if (isRoot(base)) throw new Error('the selected paths share only the filesystem root directory');
  if (!path.isAbsolute(base))
    throw new Error('the snapshot uses a path format that is incompatible with this operating system');
  let root: RootDirectory;
  try {
    root = await openRoot(base, { trustedFinalLink: true });
  } catch {
    throw new Error(base + " isn't on this computer");
  }
  const name = '.frost-probe-' + randomUUID();
  try {
    const probe = root.openDirectory(name, { create: true, exclusive: true, mode: 0o700 });
    probe.close();
    root.remove(name, true);
  } catch {
    throw new Error("can't write to " + base);
  } finally {
    root.close();
  }
  return newRestoreFolder(base, id, include);
}

// Checks before an in-place restore that the nearest existing folder above each path opens safely. `openRoot` refuses
// untrusted links on the way.
export async function canOverwrite(paths: string[]): Promise<void> {
  const seen = new Set<string>();
  for (const p of paths) {
    if (!path.isAbsolute(p))
      throw new Error('the snapshot uses a path format that is incompatible with this operating system');
    let parent = path.dirname(p);
    if (seen.has(parent)) continue;
    seen.add(parent);
    for (;;) {
      try {
        const root = await openRoot(parent, { trustedFinalLink: true });
        root.close();
        break;
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw error;
        const next = path.dirname(parent);
        if (parent === next) throw error;
        parent = next;
      }
    }
  }
}

// Represents a handle for the folder that holds a destination. Every use of it is closed on its own, and the folder
// closes with the last one. The shared target handle stays open.
class Parent {
  private uses = 1;

  constructor(
    readonly root: RootDirectory,
    private readonly shared: boolean,
  ) {}

  share(): Parent {
    this.uses++;
    return this;
  }

  close(): void {
    if (--this.uses === 0 && !this.shared) this.root.close();
  }
}

// Opens the folder that will hold `out`. Inside a target, it's opened through the retained target handle, so no restore
// path can leave the target. An in-place restore opens the absolute parent.
async function restoreParent(out: string, target?: string, targetRoot?: RootDirectory): Promise<Parent> {
  if (target && targetRoot) {
    const relative = path.relative(target, path.dirname(out));
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      throw new Error('restore path escapes the target');
    const root = directory(targetRoot, relative, { create: true, mode: 0o755 });
    return new Parent(root, root === targetRoot);
  }
  return new Parent(await openRoot(path.dirname(out), { create: true, trustedFinalLink: true }), false);
}

// Runs every step even when some fail, and returns the first error.
function cleanup(operations: (() => void)[]): unknown {
  let failure: unknown;
  for (const operation of operations) {
    try {
      operation();
    } catch (error) {
      failure ??= error;
    }
  }
  return failure;
}

// Running a restore

// Carries the progress made before a failure, including whether there's unfinished work to resume.
export class RestoreError extends Error {
  constructor(
    cause: unknown,
    public result: RestoreResult,
  ) {
    super(errorMessage(cause), { cause });
  }
}

// Restore only reads the repository, so it works without the manifest.
export async function restore(
  e: EngineLike,
  id: string,
  opts: RestoreOptions,
  signal?: AbortSignal,
): Promise<RestoreResult> {
  return new RestoreRun(e, id, opts, signal).run();
}

// Tracks a regular file waiting to be restored. `have` and `haveLen` count the leading chunks and bytes a partial file
// already holds. `partial` and `parent` keep an existing partial file open and locked until it's written, and `checked`
// is how the destination or partial file looked when it was checked.
interface Pending {
  f: File;
  out: string;
  done: boolean;
  have: number;
  haveLen: number;
  partial?: RootFile;
  parent?: Parent;
  checked?: RootStat;
}

// Represents one restore run. Its fields hold the state the steps share.
class RestoreRun {
  readonly res: RestoreResult = { files: 0, dirs: 0, bytes: 0, unfinished: false, skipped: [] };
  readonly target?: string;
  readonly base: string;
  readonly include: string[];

  // Holds the retained target folder, whether this run just created it and the locked marker of a new restore folder.
  targetRoot?: RootDirectory;
  fresh = false;
  mark?: RootFile;

  // Holds the folder opened last. Files come in path order, so the next one is usually in it too.
  recent?: { folder: string; parent: Parent };

  // Tracks the partial file being written. It's named `activeName` in `activeParent`, holds `activeLength` bytes so far
  // and looked like `activeStat` after the last write.
  active?: RootFile;
  activeParent?: Parent;
  activeName = '';
  activeLength = 0;
  activeStat?: RootStat;
  completed = false;

  // Holds the regular files in restore order. `next` indexes the next file to finish, and `need` counts the chunks it
  // still needs.
  regular: Pending[] = [];
  next = 0;
  need = 0;
  progress!: RestoreProgress;
  table!: Table;

  constructor(
    readonly e: EngineLike,
    readonly id: string,
    readonly opts: RestoreOptions,
    readonly signal?: AbortSignal,
  ) {
    this.target = opts.target ? path.resolve(opts.target) : undefined;
    this.base = opts.base ?? '';
    this.include = opts.include ?? [];
  }

  // Runs the steps in order. A failure keeps what a later restore can resume, and the handles are always released.
  async run(): Promise<RestoreResult> {
    let failed = false;
    try {
      const files = await this.select();
      this.checkDestinations(files);
      await this.openTarget();
      this.prepare(files);
      try {
        if (!this.fresh) await this.checkExisting();
        this.progress.checking = false;
        this.progress.bytes = 0;
        await this.settle();
        await this.download();
        await this.restoreSymlinks(files);
        await this.restoreFolders(files);
        this.signal?.throwIfAborted();
        this.completed = true;
        return this.res;
      } finally {
        // Partial files that were opened but never reached stay on disk for a later resume.
        for (const r of this.regular) {
          if (r.partial) this.res.unfinished = true;
          cleanup([() => r.partial?.close(), () => r.parent?.close()]);
        }
      }
    } catch (err) {
      // A new folder's marker or a partial file with data is left for a later restore to resume.
      failed = true;
      this.res.unfinished ||= !!this.mark || (!!this.activeName && this.activeLength > 0);
      throw new RestoreError(err, this.res);
    } finally {
      const error = this.release();
      if (!failed && error) throw new RestoreError(error, this.res);
    }
  }

  // Determines where a file goes, relative to the target or as its own absolute path.
  relOf(p: string): string {
    return this.target ? restoreRel(p, this.base) : safeRel(p);
  }

  dest(f: File): string {
    return this.target ? path.join(this.target, this.relOf(f.path)) : f.path;
  }

  // Opens the folder that will hold `out`, or uses the one that's already open.
  async parentOf(out: string): Promise<Parent> {
    const folder = path.dirname(out);
    if (this.recent?.folder !== folder) {
      const parent = await restoreParent(out, this.target, this.targetRoot);
      this.closeRecent();
      this.recent = { folder, parent };
    }
    return this.recent!.parent.share();
  }

  closeRecent(): void {
    const recent = this.recent;
    this.recent = undefined;
    recent?.parent.close();
  }

  report(name: string): void {
    this.progress.path = name;
    this.opts.progress?.({ ...this.progress });
  }

  // 1. Selecting and checking

  // Loads the file list and selects the files to restore. The root folder isn't restored. With a `base`, neither are
  // `base` and the folders above it, because the target stands in for `base`.
  async select(): Promise<File[]> {
    let tree;
    try {
      tree = await this.e.repo.loadTree(this.id, this.signal);
    } catch (err) {
      throw new Error(`loading snapshot ${this.id}: ${errorMessage(err)}`, { cause: err });
    }

    const { base, include } = this;
    if (base && !this.target) throw new Error('a restore base needs a target');
    const included = (p: string) =>
      !include.length ||
      include.some(inc => {
        inc = slash(inc).replace(/\/$/, '');
        return p === inc || p.startsWith(inc + '/');
      });
    const files = tree.files.filter(
      f =>
        !(f.path === '/' && f.type === 'dir') &&
        !(base && f.type === 'dir' && (base + '/').startsWith(f.path.replace(/\/$/, '') + '/')) &&
        included(f.path),
    );
    if (!files.length) throw new Error('no items in the snapshot match the specified paths');
    this.signal?.throwIfAborted();
    return files;
  }

  // Checks every destination before writing anything. Names are compared without case on Windows and macOS, whose
  // filesystems usually ignore it. macOS filesystems also treat composed and decomposed forms of a name (é and e plus
  // an accent) as one file, so names are compared decomposed there. Chunk IDs are normalised on the way.
  checkDestinations(files: File[]): void {
    const destinations = new Map<string, string>();
    for (const f of files) {
      let rel = this.relOf(f.path);
      if (!this.target && !path.isAbsolute(f.path))
        throw new Error(`can't restore foreign or relative path ${JSON.stringify(f.path)} in place`);
      if (process.platform === 'win32' || process.platform === 'darwin') rel = rel.toLowerCase();
      if (process.platform === 'darwin') rel = rel.normalize('NFD');
      if (destinations.has(rel)) throw new Error(`duplicate restore destination ${JSON.stringify(f.path)}`);
      if (this.opts.newTarget && rel.toLowerCase() === marker)
        throw new Error(
          `unable to restore \`${JSON.stringify(f.path)}\` into a new folder due to a name collision with internal repository structures.`,
        );
      if (!['file', 'dir', 'symlink'].includes(f.type)) throw new Error(`unknown file type ${JSON.stringify(f.type)}`);
      if ((f.size ?? 0) < 0 || !Number.isSafeInteger(f.size ?? 0))
        throw new Error(`negative file size for ${JSON.stringify(f.path)}`);
      if (f.chunks) {
        f.chunks = f.chunks.map(c => {
          try {
            return parseID(c);
          } catch {
            throw new Error('invalid chunk ID ' + JSON.stringify(c));
          }
        });
      }
      destinations.set(rel, f.type);
    }

    // No destination may sit below one that isn't a folder.
    for (const rel of destinations.keys()) {
      for (
        let parent = path.posix.dirname(slash(rel));
        parent !== '.' && parent !== '/';
        parent = path.posix.dirname(parent)
      ) {
        if (destinations.has(parent) && destinations.get(parent) !== 'dir')
          throw new Error(`restore path ${JSON.stringify(rel)} has a non-directory ancestor`);
      }
    }
  }

  // 2. The target

  // Opens the target. A new target is created exclusively. If it already exists, it must hold this restore's marker.
  async openTarget(): Promise<void> {
    const { target, id, include } = this;
    if (!target) {
      if (this.opts.newTarget) throw new Error('new restore target is empty');
      return;
    }

    if (this.opts.newTarget) {
      const parent = await openRoot(path.dirname(target), { create: true, mode: 0o700, trustedFinalLink: true });
      try {
        try {
          this.targetRoot = parent.openDirectory(path.basename(target), { create: true, exclusive: true, mode: 0o700 });
          this.fresh = true;
        } catch (error) {
          if (errorCode(error) !== 'EEXIST')
            throw new Error('creating new restore target: ' + errorMessage(error), { cause: error });
          this.targetRoot = parent.openDirectory(path.basename(target));
        }
      } finally {
        parent.close();
      }
    } else this.targetRoot = await openRoot(target, { create: true, mode: 0o700 });
    if (!this.opts.newTarget) return;

    if (!this.fresh) {
      const stat = existing(this.targetRoot, marker);
      if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error('the restore folder already exists');
    }
    this.mark = this.targetRoot.open(marker, {
      read: true,
      write: true,
      create: this.fresh,
      exclusive: this.fresh,
      mode: 0o600,
    });
    lockFile(this.mark);
    if (this.fresh) {
      this.mark.writeFile(markerText(id, include));
      this.mark.sync();
    } else if (JSON.stringify(JSON.parse(readAll(this.mark, 1 << 20).toString())) !== markerText(id, include))
      throw new Error('the target directory contains an incomplete restore state from another operation');
  }

  // Lists the regular files in order and sets up the progress report.
  prepare(files: File[]): void {
    this.table = newTable(this.e.repo.key.chunkerSeed());
    this.regular = files
      .filter(f => f.type === 'file')
      .map(f => ({ f, out: this.dest(f), done: false, have: 0, haveLen: 0 }));
    this.progress = {
      checking: !this.fresh,
      path: '',
      files: 0,
      totalFiles: this.regular.length,
      bytes: 0,
      totalBytes: this.regular.reduce((n, r) => n + (r.f.size ?? 0), 0),
    };
  }

  // 3. What's already there

  // Checks each destination that already exists. A complete destination is skipped, and an existing partial file keeps
  // its matching leading chunks.
  async checkExisting(): Promise<void> {
    for (const r of this.regular) {
      this.signal?.throwIfAborted();
      const parent = await this.parentOf(r.out);
      try {
        const name = path.basename(r.out);
        const st = existing(parent.root, name);
        if (st?.isFile() && !st.isSymbolicLink() && st.size === (r.f.size ?? 0)) {
          let file: RootFile | undefined;
          try {
            file = parent.root.open(name, { read: true });
            const opened = file.stat();
            if (sameFile(st, opened)) {
              const have = await this.matched(file, r.f, opened);
              r.done =
                have.stat.size === (r.f.size ?? 0) &&
                have.n === (r.f.chunks?.length ?? 0) &&
                have.len === (r.f.size ?? 0) &&
                // Updating linked metadata would also change an alias outside the target. A fresh partial separates
                // those destinations; matching metadata needs no writes.
                (have.stat.nlink === 1 ||
                  ((have.stat.mode & 0o777) === (r.f.mode & 0o777) && have.stat.mtimeNs === timeValue(r.f.mtime)));
              if (r.done) r.checked = have.stat;
            }
          } catch {
            this.signal?.throwIfAborted();
          } finally {
            file?.close();
          }
        }
        if (r.done) continue;
        const namePartial = partialName(this.id, r.f.path);
        const ps = existing(parent.root, namePartial);
        if (!ps) continue;
        if (!ps.isFile() || ps.isSymbolicLink())
          throw new Error(`restoring ${r.f.path}: ${namePartial} isn't a regular file`);
        if (ps.nlink !== 1) throw new Error(`restoring ${r.f.path}: ${namePartial} has more than one link`);
        r.partial = parent.root.open(namePartial, { read: true, write: true });
        lockFile(r.partial);
        const opened = r.partial.stat();
        if (!sameFile(ps, opened) || opened.nlink !== 1)
          throw new Error(`restoring ${r.f.path}: ${namePartial} changed while it was opened`);
        r.parent = parent;
        const have = await this.matched(r.partial, r.f, opened);
        if (have.stat.nlink !== 1) throw new Error(`restoring ${r.f.path}: ${namePartial} has more than one link`);
        r.have = have.n;
        r.haveLen = have.len;
        r.checked = have.stat;
      } finally {
        if (r.parent !== parent) parent.close();
      }
    }
  }

  // Chunks an existing file and counts its leading chunks that match the snapshot's keyed IDs. Names alone are never
  // trusted.
  async matched(file: RootFile, f: File, before: RootStat): Promise<{ n: number; len: number; stat: RootStat }> {
    const signal = this.signal;
    let n = 0;
    let len = 0;
    async function* input() {
      let offset = 0;
      const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(before.size, 1)));
      for (;;) {
        signal?.throwIfAborted();
        const read = file.read(buffer, 0, buffer.length, offset);
        if (!read.bytesRead) return;
        offset += read.bytesRead;
        yield buffer.subarray(0, read.bytesRead);
      }
    }
    for await (const b of chunks(input(), this.table)) {
      signal?.throwIfAborted();
      if (n >= (f.chunks?.length ?? 0) || this.e.repo.key.chunkID(b) !== f.chunks![n]) break;
      n++;
      len += b.length;
      this.progress.bytes += b.length;
      this.report(f.path);
    }
    const stat = file.stat();
    return sameContents(before, stat) ? { n, len, stat } : { n: 0, len: 0, stat };
  }

  // 4. Downloading and finishing files

  // Downloads every missing chunk across the selection. Chunks arrive in request order, so each one belongs to the
  // active file, `regular[next]`. A chunk that storage lost or damaged costs only that file, and downloading starts
  // again from the file after it. Storage that can't be reached still stops the restore, so it can resume later.
  async download(): Promise<void> {
    for (;;) {
      const ids = this.regular.slice(this.next).flatMap(r => (r.done ? [] : (r.f.chunks ?? []).slice(r.have)));
      try {
        await this.e.repo.fetch(
          ids,
          this.e.downloaders > 0 ? this.e.downloaders : 8,
          (_i, data) => this.write(data),
          this.signal,
        );
        return;
      } catch (err) {
        this.signal?.throwIfAborted();
        if (!(err instanceof ChunkError) || !isLost(err) || !this.active) throw err;
        this.progress.bytes -= this.activeLength;
        this.discard();
        this.activeLength = 0;
        this.need = 0;
        this.res.skipped.push({
          path: this.regular[this.next].f.path,
          reason: `storage lost or damaged its data (chunk ${err.id.slice(0, 12)})`,
        });
        this.next++;
        await this.settle();
      }
    }
  }

  // Appends one downloaded chunk to the active partial file and finishes the file when it was the last one.
  async write(data: Buffer): Promise<void> {
    this.signal?.throwIfAborted();
    const r = this.regular[this.next];
    const active = this.active!;
    if (!sameContents(this.activeStat!, active.stat()))
      throw new Error(`restoring ${r.f.path}: the partial file changed while it was restored`);
    if (data.length > (r.f.size ?? 0) - this.activeLength) {
      this.discard();
      throw new Error(`restoring ${r.f.path}: data exceeds recorded size`);
    }
    let written = 0;
    while (written < data.length) {
      this.signal?.throwIfAborted();
      const count = active.write(data, written, data.length - written, this.activeLength + written).bytesWritten;
      if (!count) throw new Error('restore write made no progress');
      written += count;
    }
    this.activeLength += data.length;
    this.activeStat = active.stat();
    if (this.activeStat.nlink !== 1) throw new Error(`restoring ${r.f.path}: the partial file has more than one link`);
    this.need--;
    this.progress.bytes += data.length;
    this.res.bytes = this.progress.bytes;
    this.report(r.f.path);
    if (data.length >= 1024 * 1024) await yieldIO();
    if (!this.need) await this.settle();
  }

  // Finishes files in order until one needs downloaded chunks. That file's partial file is opened, truncated to its
  // matching chunks and left active. A finished partial file is checked against its recorded size, flushed and renamed
  // into place.
  async settle(): Promise<void> {
    while (this.next < this.regular.length) {
      this.signal?.throwIfAborted();
      const r = this.regular[this.next];
      if (!r.done && !this.active) await this.activate(r);
      if (!r.done && this.need) return;
      if (r.done) await this.touchUp(r);
      else this.finishActive(r);
      this.progress.files++;
      this.res.files = this.progress.files;
      this.res.bytes = this.progress.bytes;
      this.report(r.f.path);
      this.next++;
      if (this.next % 32 === 0) await yieldIO();
    }
    this.signal?.throwIfAborted();
  }

  // Opens or creates the file's partial file, keeps only its matching chunks and makes it the active one. It becomes
  // active only once it's open, with its name and the bytes it holds set together. A failure after that keeps a partial
  // file with data for a resume and removes an empty one, and a failure before it leaves the folder alone.
  async activate(r: Pending): Promise<void> {
    this.activeParent = r.parent ?? (await this.parentOf(r.out));
    r.parent = undefined;
    const name = partialName(this.id, r.f.path);
    const active =
      r.partial ??
      this.activeParent.root.open(name, {
        read: true,
        write: true,
        create: true,
        exclusive: true,
        mode: 0o600,
      });
    this.active = active;
    this.activeName = name;
    this.activeLength = r.haveLen;
    r.partial = undefined;
    lockFile(active);
    const current = active.stat();
    if (current.nlink !== 1 || (r.checked && !sameContents(r.checked, current)))
      throw new Error(`restoring ${r.f.path}: the partial file changed after it was checked`);
    if (current.size !== this.activeLength) {
      active.truncate(this.activeLength);
      this.activeStat = active.stat();
    } else this.activeStat = current;
    this.progress.bytes += r.haveLen;
    this.need = (r.f.chunks?.length ?? 0) - r.have;
  }

  // A destination that's already complete only gets its mode and time put right.
  async touchUp(r: Pending): Promise<void> {
    const ns = timeValue(r.f.mtime);
    const parent = await this.parentOf(r.out);
    let file: RootFile | undefined;
    try {
      file = parent.root.open(path.basename(r.out), { read: true });
      const current = file.stat();
      if (!sameContents(r.checked!, current))
        throw new Error(`restoring ${r.f.path}: the destination changed after it was checked`);
      const mode = r.f.mode & 0o777;
      if ((current.mode & 0o777) !== mode) file.chmod(mode);
      if (current.mtimeNs !== ns) file.utimes(ns, ns);
    } finally {
      file?.close();
      parent.close();
    }
    this.progress.bytes += r.f.size ?? 0;
  }

  // Checks the active partial file is complete and unchanged, flushes it and renames it over the destination.
  finishActive(r: Pending): void {
    const ns = timeValue(r.f.mtime);
    const active = this.active!;
    const parent = this.activeParent!;
    if (!sameContents(this.activeStat!, active.stat()))
      throw new Error(`restoring ${r.f.path}: the partial file changed while it was restored`);
    if (this.activeLength !== (r.f.size ?? 0)) {
      this.discard();
      throw new Error(`restoring ${r.f.path}: size mismatch`);
    }
    active.chmod(r.f.mode & 0o777);
    active.utimes(ns, ns);
    active.sync();
    const final = active.stat();
    const named = existing(parent.root, this.activeName);
    if (final.nlink !== 1 || final.size !== this.activeLength || !named || !sameFile(final, named))
      throw new Error(`restoring ${r.f.path}: the partial file changed while it was restored`);
    active.close();
    this.active = undefined;

    // A folder at the destination gets a clear error. POSIX refuses to rename a file over a folder, so there the check
    // only runs after a failed rename, saving a lookup per file. Windows checks first, because its replacing rename
    // isn't documented to refuse every folder.
    const name = path.basename(r.out);
    const folderInTheWay = () => existing(parent.root, name)?.isDirectory();
    if (process.platform === 'win32' && folderInTheWay()) throw new Error('destination is a directory: ' + r.out);
    try {
      parent.root.rename(this.activeName, parent.root, name);
    } catch (err) {
      if (folderInTheWay()) throw new Error('destination is a directory: ' + r.out);
      throw err;
    }
    this.activeName = '';
    parent.close();
    this.activeParent = undefined;
  }

  // Closes and deletes the partial file being written.
  discard(): void {
    this.active?.close();
    this.active = undefined;
    if (this.activeParent && this.activeName) this.activeParent.root.remove(this.activeName);
    this.activeName = '';
    this.activeParent?.close();
    this.activeParent = undefined;
  }

  // 5. Symlinks and folders

  // Symlinks come after regular files. Each is created under a temporary name and renamed into place.
  async restoreSymlinks(files: File[]): Promise<void> {
    for (const f of files.filter(f => f.type === 'symlink')) {
      this.signal?.throwIfAborted();
      const out = this.dest(f);
      const parent = await this.parentOf(out);
      const tmp = '.frost-restore-' + randomUUID();
      let error: unknown;
      try {
        try {
          parent.root.symlink(f.target ?? '', tmp);
        } catch (cause) {
          // Windows needs a privilege for some links, and some filesystems have none.
          if (!['EPERM', 'EACCES', 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(errorCode(cause) ?? ''))
            throw cause;
          this.res.skipped.push({ path: f.path, reason: "this system can't create the link: " + errorMessage(cause) });
          continue;
        }
        parent.root.rename(tmp, parent.root, path.basename(out));
      } catch (cause) {
        error = cause;
        throw cause;
      } finally {
        const failure = cleanup([
          () => {
            try {
              parent.root.remove(tmp);
            } catch (cause) {
              if (errorCode(cause) !== 'ENOENT') throw cause;
            }
          },
          () => parent.close(),
        ]);
        if (!error && failure) throw failure;
      }
    }
  }

  // Folder modes and times go last, deepest first, so file writes can't change a folder's time and a restrictive mode
  // can't block the folders below it. The placeholder name makes `restoreParent` open the folder itself.
  async restoreFolders(files: File[]): Promise<void> {
    this.closeRecent();
    for (const f of files.filter(f => f.type === 'dir').sort((a, b) => compare(b.path, a.path))) {
      this.signal?.throwIfAborted();
      const parent = await restoreParent(path.join(this.dest(f), '.frost-directory'), this.target, this.targetRoot);
      try {
        parent.root.chmod(f.mode & 0o777);
        const ns = timeValue(f.mtime);
        parent.root.utimes(ns, ns);
        this.res.dirs++;
      } finally {
        parent.close();
      }
    }
  }

  // Releasing

  // Closes every handle. An empty partial file is removed, and the marker is removed only after a complete restore.
  // Returns the first error.
  release(): unknown {
    return cleanup([
      () => this.active?.close(),
      () => {
        if (!this.activeLength && this.activeName && this.activeParent) {
          try {
            this.activeParent.root.remove(this.activeName);
          } catch (cause) {
            if (errorCode(cause) !== 'ENOENT') throw cause;
          }
        }
      },
      () => this.activeParent?.close(),
      () => this.closeRecent(),
      () => this.mark?.close(),
      () => {
        if (this.mark && this.completed) {
          try {
            this.targetRoot!.remove(marker);
          } catch {}
        }
      },
      () => this.targetRoot?.close(),
    ]);
  }
}
