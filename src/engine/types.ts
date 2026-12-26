// Defines shared types for backup, restore and verification, along with helpers for counting changes. The CLI and TUI
// import these through index.ts.

import type { Manifest } from '../core/manifest.js';
import type { Repo } from '../core/repo.js';
import type { Snapshot, File, Tree } from '../core/snapshot.js';

export type { Snapshot, File, Tree };

// Tracks running backup totals, reported after each file.
export interface Progress {
  path: string;
  files: number;
  bytes: number;
  newBytes: number;
  uploadedBytes: number;
}

export interface BackupOptions {
  paths: string[];
  exclude?: string[];
  dryRun?: boolean;
  host?: string;
  // How long to wait for another computer that's deleting snapshots, in milliseconds.
  lockWait?: number;
  progress?: (p: Progress) => void;
}

interface ChangeCount {
  added: number;
  changed: number;
  removed: number;
}

// Records differences from the last saved snapshot, counted separately for files and folders.
export interface Changes {
  files: ChangeCount;
  folders: ChangeCount;
}

// Represents a file with new bytes to upload, listed by a dry run.
export interface PlannedFile {
  path: string;
  size: number;
  newBytes: number;
}

export interface BackupResult {
  snapshot: Snapshot;
  unchanged: boolean;
  changes: Changes;
  compared: boolean;
  planned: PlannedFile[];
}

// Represents the outcome of the latest backup, kept in the manifest for `status` and the browser.
export interface LastRun {
  time: string;
  snapshot_id?: string;
  unchanged?: boolean;
  error?: string;
  skipped?: number;
  kept?: number;
  missing?: string[];
}

export interface VerifyResult {
  time: string;
  checked: number;
  total: number;
  failures?: string[];
  // Set when an earlier check already reported every failure, and no backup since then has had the data to repair it.
  known?: boolean;
}

// `checking` is true while a resumed or overwrite restore compares files that are already there.
export interface RestoreProgress {
  checking: boolean;
  path: string;
  files: number;
  totalFiles: number;
  bytes: number;
  totalBytes: number;
}

export interface RestoreOptions {
  target?: string;
  newTarget?: boolean;
  base?: string;
  include?: string[];
  progress?: (p: RestoreProgress) => void;
}

export interface RestoreResult {
  files: number;
  dirs: number;
  bytes: number;
  unfinished: boolean;
  // Items left out because storage lost their data or this system can't create them. Everything else was restored.
  skipped: { path: string; reason: string }[];
}

// Defines what backup, restore and verification need from an engine. The manifest is optional because restore works
// without it, and the browser restores with a repository-only engine.
export interface EngineLike {
  repo: Repo;
  manifest?: Manifest;
  uploaders: number;
  downloaders: number;
  // Runs as a test hook after each chunk of a source file is read.
  chunkRead?: (path: string) => void | Promise<void>;
}

export function emptyChanges(): Changes {
  return { files: { added: 0, changed: 0, removed: 0 }, folders: { added: 0, changed: 0, removed: 0 } };
}

export function changesNone(c: Changes): boolean {
  return Object.values(c.files).every(n => !n) && Object.values(c.folders).every(n => !n);
}
