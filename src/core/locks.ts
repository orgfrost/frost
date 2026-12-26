// Keeps backups and deletions on different computers apart. The manifest's lock only covers one computer, so each side
// also creates a small sealed object under `locks/` and then looks for the other side's. Storage lists an object as soon
// as it's created, so at least one of two that start together sees the other.
//
// A computer that stops without removing its lock would block the rest, so a lock that hasn't been renewed for a while
// can be removed by anyone. A backup therefore checks that its lock is still there after storing its file list and
// before its snapshot appears. A deletion removes old locks before it reads the file lists, so it either sees that file
// list or has already removed the lock.

import { randomUUID } from 'node:crypto';
import { sleep } from './abort.js';
import { isLost, type Repo } from './repo.js';
import { errNotFound } from './storage.js';

type LockKind = 'backup' | 'delete';

interface LockBody {
  kind: LockKind;
  owner: string;
  host: string;
  time: string;
}

// Holds the waits, in milliseconds. A lock is renewed every `renew`, and others may remove it once it's `stale` old. A
// deletion gives up on its own lock after `quit`, well before that. After removing another computer's deletion lock, a
// command waits `grace`, so requests already on their way can land. Tests shorten these.
export const lockTiming = { renew: 5 * 60e3, quit: 20 * 60e3, stale: 30 * 60e3, grace: 30e3, poll: 5e3 };

// The longest one deletion request may take, well inside `grace`.
const requestTime = 20e3;

// Thrown when another computer is using the storage in a way that can't overlap with this command.
export class LockConflict extends Error {
  constructor(
    readonly kind: LockKind,
    readonly host: string,
  ) {
    super(
      (kind === 'delete' ? `snapshots are being deleted from ${host}` : `${host} is backing up to this storage`) +
        '; try again once it finishes. If it stopped partway, its hold ends within 30 minutes',
    );
  }
}

// Thrown when another computer removed this one's lock, which happens after a long pause such as sleep.
export class LockLostError extends Error {}

const lockKey = (kind: LockKind) => `locks/${kind}-${randomUUID().replaceAll('-', '')}`;
const kindOf = (key: string): LockKind => (key.startsWith('locks/delete-') ? 'delete' : 'backup');

// Reports whether any computer holds, or left behind, a deletion lock.
export async function deleting(repo: Repo, signal?: AbortSignal): Promise<boolean> {
  return (await repo.backend.list('locks/', signal)).some(key => kindOf(key) === 'delete');
}

interface LockOptions {
  // Identifies this computer's manifest. Its lock lets one process in at a time, so a storage lock with the same owner
  // was left by a process that's gone.
  owner: string;
  host: string;
  // How long to wait for another computer to finish, in milliseconds.
  wait?: number;
  signal?: AbortSignal;
}

export class StorageLock {
  #timer?: NodeJS.Timeout;
  #work: Promise<void> = Promise.resolve();
  #renewed = Date.now();
  #lost = false;
  // Ends requests still being retried once a deletion's lock is too old. A computer waking from sleep would otherwise
  // carry on with them, so this looks at the clock often.
  #expired = new AbortController();
  #watch?: NodeJS.Timeout;

  private constructor(
    private repo: Repo,
    private kind: LockKind,
    private options: LockOptions,
    private key: string,
  ) {}

  // Creates the lock, then waits for every lock it can't overlap with. A deletion can't overlap with anything, and
  // backups can overlap with each other.
  static async acquire(repo: Repo, kind: LockKind, options: LockOptions): Promise<StorageLock> {
    const lock = new StorageLock(repo, kind, options, lockKey(kind));
    await lock.#create(options.signal);
    try {
      await lock.#waitForOthers();
    } catch (error) {
      await lock.release();
      throw error;
    }
    lock.#timer = setInterval(() => lock.#queue(() => lock.#renew()), lockTiming.renew);
    lock.#timer.unref();
    if (kind === 'delete') {
      lock.#watch = setInterval(() => {
        if (lock.#tooOld()) lock.#expired.abort(lock.#lostError());
      }, 250);
      lock.#watch.unref();
    }
    return lock;
  }

  async #create(signal?: AbortSignal): Promise<void> {
    const { owner, host } = this.options;
    this.#renewed = Date.now();
    const body: LockBody = { kind: this.kind, owner, host, time: new Date(this.#renewed).toISOString() };
    await this.repo.putJSON(this.key, body, signal);
  }

  async #waitForOthers(): Promise<void> {
    const { owner, wait = 0, signal } = this.options;
    const { backend } = this.repo;
    const start = Date.now();
    let removedDeletion = false;
    for (;;) {
      let conflict: LockConflict | undefined;
      let moved = false;
      for (const key of await backend.list('locks/', signal)) {
        const kind = kindOf(key);
        if (key === this.key || (this.kind === 'backup' && kind === 'backup')) continue;
        let body: LockBody | undefined;
        try {
          body = await this.repo.getJSON<LockBody>(key, signal);
        } catch (error) {
          // It was released, or renewed under a new name that this listing may not have.
          if (error === errNotFound) {
            moved = true;
            continue;
          }
          if (!isLost(error) && !(error instanceof SyntaxError)) throw error;
        }
        const own = body?.owner === owner;
        if (own || !body || !(Date.now() - Date.parse(body.time) < lockTiming.stale)) {
          await backend.delete(key, signal);
          removedDeletion ||= kind === 'delete' && !own;
        } else conflict = new LockConflict(kind, body.host);
      }
      if (!conflict && moved) continue;
      if (!conflict) break;
      if (Date.now() - start >= wait) throw conflict;
      await sleep(lockTiming.poll, signal);
      if (Date.now() - this.#renewed >= lockTiming.renew) await this.#renew();
    }
    if (removedDeletion) await sleep(lockTiming.grace, signal);
  }

  // Runs renewals one at a time. A failed one is tried again at the next interval.
  #queue(work: () => Promise<void>): void {
    this.#work = this.#work.then(work).catch(() => {});
  }

  // Replaces the lock with a new one. A lock old enough that another computer may be removing it is left alone, because
  // recreating it then would hide that it was gone.
  async #renew(): Promise<void> {
    if (this.#lost || this.#tooOld()) return;
    const old = this.key;
    try {
      await this.repo.backend.get(old);
    } catch (error) {
      if (error === errNotFound) this.#lost = true;
      throw error;
    }
    const before = this.#renewed;
    this.key = lockKey(this.kind);
    try {
      await this.#create();
    } catch (error) {
      this.key = old;
      this.#renewed = before;
      throw error;
    }
    await this.repo.backend.delete(old);
  }

  #tooOld(): boolean {
    return Date.now() - this.#renewed > lockTiming.quit;
  }

  #lostError(): LockLostError {
    this.#lost = true;
    return new LockLostError(
      this.kind === 'delete'
        ? 'this computer paused for too long while deleting, so it stopped. Run the same command again to finish'
        : 'this computer paused for too long, and another one deleted snapshots meanwhile. Run the backup again',
    );
  }

  // Deletes one object. The clock decides right before each request, because the computer can sleep between any two.
  async delete(key: string, signal?: AbortSignal): Promise<void> {
    if (this.#lost || this.#tooOld()) throw this.#lostError();
    const signals = [this.#expired.signal, AbortSignal.timeout(requestTime), ...(signal ? [signal] : [])];
    await this.repo.backend.delete(key, AbortSignal.any(signals));
  }

  // Throws unless the lock is still in storage. A deletion must also have renewed it recently, since it destroys data
  // that another computer could start using once the lock is gone.
  async check(signal?: AbortSignal): Promise<void> {
    await this.#work;
    signal?.throwIfAborted();
    if (this.kind === 'delete' && this.#tooOld()) throw this.#lostError();
    if (!this.#lost)
      try {
        await this.repo.backend.get(this.key, signal);
        return;
      } catch (error) {
        if (error !== errNotFound) throw error;
      }
    throw this.#lostError();
  }

  // Removes the lock. A failure only means it goes stale.
  async release(): Promise<void> {
    clearInterval(this.#timer);
    clearInterval(this.#watch);
    await this.#work;
    await this.repo.backend.delete(this.key, AbortSignal.timeout(10_000)).catch(() => {});
  }
}
