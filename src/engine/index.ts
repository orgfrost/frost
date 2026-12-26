// The engine runs backup, restore and verification against one repository and, optionally, its manifest. The CLI and
// TUI use the Engine class; the work itself lives in backup.ts, restore.ts and verify.ts.

import type { Manifest } from '../core/manifest.js';
import type { Repo } from '../core/repo.js';
import { backup, ownHosts } from './backup.js';
import { Deletion, type DeleteProgress } from './delete.js';
import { restore } from './restore.js';
import type { BackupOptions, LastRun, RestoreOptions, VerifyResult } from './types.js';
import { refreshSnapshots, verify } from './verify.js';
export * from './types.js';
export * from './restore.js';
export { ownHosts } from './backup.js';
export { deletable, expired, keepsAll, type Deletion, type DeleteProgress, type KeepRule } from './delete.js';
export { goneText, unreadableText } from './verify.js';

export class Engine {
  // Limits concurrent chunk uploads and downloads.
  uploaders = 4;
  downloaders = 8;

  // Provides a test hook for backup reads, described in EngineLike.
  chunkRead?: (path: string) => void | Promise<void>;

  // Leaving out the manifest gives a repository-only engine, which can restore but can't back up or verify.
  constructor(
    public repo: Repo,
    public manifest?: Manifest,
  ) {}

  backup(opts: BackupOptions, signal?: AbortSignal) {
    return backup(this, opts, signal);
  }

  restore(id: string, opts: RestoreOptions = {}, signal?: AbortSignal) {
    return restore(this, id, opts, signal);
  }

  verify(n: number, full = false, signal?: AbortSignal) {
    return verify(this, n, full, signal);
  }

  // Works out what deleting these snapshots frees. The result's `run` deletes them.
  planDeletion(ids: string[], signal?: AbortSignal, progress?: (p: DeleteProgress) => void): Promise<Deletion> {
    return Deletion.plan(this, ids, signal, progress);
  }

  refreshSnapshots(signal?: AbortSignal) {
    return refreshSnapshots(this, signal);
  }

  lastBackup(): LastRun | undefined {
    return this.manifest?.getMeta<LastRun>('last_backup');
  }

  // Lists the names this computer's snapshots go by.
  ownHosts(hostname: string): string[] {
    return this.manifest ? ownHosts(this.manifest, hostname) : [hostname];
  }

  lastVerify(): VerifyResult | undefined {
    return this.manifest?.getMeta<VerifyResult>('verify');
  }

  // Verification is due when the last check is missing, found something new, invalid, more than a day old or dated in
  // the future.
  verifyDue(): boolean {
    const v = this.lastVerify();
    const age = v ? Date.now() - Date.parse(v.time) : Infinity;
    return !v || (!!v.failures?.length && !v.known) || !Number.isFinite(age) || age < 0 || age > 24 * 3600_000;
  }
}
