// Defines the contract between the CLI and the TUI, covering the types, states and errors both sides use. The CLI and
// the demo build a `BrowserRepo` and `State` from a real or fake repository and hand them to the browser, and connect
// setup's storage checks through `RepoState` and `ConnectError`. Core types are re-exported so the TUI has one place to
// import them from.

import type { Snapshot, Tree } from '../core/snapshot.js';
export type { Snapshot, Stats, FileEntry, Tree, Change } from '../core/snapshot.js';
export type { Storage, Config } from '../core/config.js';

// Describes what setup found when it connected. `New` has no backups yet, and `LocalOK` has backups this machine's key
// opens. `NeedsPhrase` and `LocalWrong` have backups that need their recovery phrase, because there's no local key or
// it's a different one.
export enum RepoState {
  New,
  LocalOK,
  NeedsPhrase,
  LocalWrong,
}

// Thrown when a connection fails because of one setting. `about` matches a setup `Field`'s `about`, so setup can put
// the cursor on the field to fix.
export class ConnectError extends Error {
  constructor(
    public about: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Key {
  phrase(): string;
  fingerprint(): string;
}

export interface LastRun {
  time: string;
  error?: string;
  skipped?: number;
  kept?: number;
}

export interface VerifyResult {
  time: string;
  checked: number;
  failures?: unknown[];
  known?: boolean;
}

// `State` holds what the CLI already knows when the browser opens, so the home screen can show it straight away.
// `known` doubles as a snapshot cache, so the repository only fetches snapshots it hasn't seen.
export interface State {
  known?: Map<string, Snapshot> | Record<string, Snapshot>;
  // Lists the names this computer's snapshots go by. Without it, no snapshot is called another computer's.
  own?: string[];
  last?: LastRun;
  hasLast?: boolean;
  verify?: VerifyResult;
  hasVerify?: boolean;
  version?: string;
  updates?: string;
}

export interface RestoreResult {
  files: number;
  dirs?: number;
  bytes: number;
  unfinished?: boolean;
  skipped?: { path: string; reason: string }[];
}

export interface RestoreOptions {
  target?: string;
  newTarget?: boolean;
  base?: string;
  include: string[];
  progress?: (p: { files: number; totalFiles: number; path: string }) => void;
}

// Describes what deleting a snapshot would do. `run` does it. Nothing is held in between, so a backup can start while the
// question is on screen.
export interface DeletePlan {
  bytes: number;
  damaged: boolean;
  // Set when older versions of Frost on other computers lose access.
  locksOut: boolean;
  run(progress: (done: number, total: number) => void, signal?: AbortSignal): Promise<void>;
}

// `BrowserRepo` is the narrow repository surface the browser needs. The CLI adapts the real repository to it, and tests
// fake it.
export interface BrowserRepo {
  label: string;
  fingerprint: string;
  // Calls `unreadable` for each snapshot whose header is lost or damaged, and leaves it out.
  snapshots(known?: State['known'], signal?: AbortSignal, unreadable?: (id: string) => void): Promise<Snapshot[]>;
  loadTree(id: string, signal?: AbortSignal): Promise<Tree>;
  restore(id: string, opts: RestoreOptions, signal?: AbortSignal): Promise<RestoreResult>;
  // Without this, the browser doesn't offer to delete.
  planDelete?(id: string, signal?: AbortSignal): Promise<DeletePlan>;
}
