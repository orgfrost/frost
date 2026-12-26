// Tests deleting snapshots, with two computers that share one storage, deletions stopped at every step and storage locks
// left behind.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { LockConflict, LockLostError, lockTiming, StorageLock } from '../../src/core/locks.js';
import { Manifest } from '../../src/core/manifest.js';
import { chunkKey, Repo } from '../../src/core/repo.js';
import { emptyStats, newID, type Snapshot } from '../../src/core/snapshot.js';
import { Engine, expired } from '../../src/engine/index.js';
import { UnknownNeedsError } from '../../src/engine/delete.js';
import { fixture, random } from '../support.js';

lockTiming.poll = 5;
lockTiming.grace = 5;

type Fixture = Awaited<ReturnType<typeof fixture>>;

// Adds a second computer with its own manifest on the same storage.
async function another(t: TestContext, f: Fixture): Promise<Engine> {
  const manifest = await Manifest.open(path.join(f.root, 'other', 'manifest.jsonl'));
  t.after(() => manifest.close());
  return new Engine(await Repo.open(f.memory, f.repo.key), manifest);
}

const backup = (e: Engine, f: Fixture, host = 'one') => e.backup({ paths: [f.src], host });

// Every snapshot left in storage must restore in full, and every chunk left must belong to one.
async function intact(f: Fixture, leaks = false): Promise<void> {
  const repo = await Repo.open(f.memory, f.repo.key);
  const used = new Set<string>();
  for (const id of await repo.snapshotIDs()) {
    for (const chunk of (await repo.loadTreeIndex(id)).chunks) used.add(chunk);
    for (const file of (await repo.loadTree(id)).files)
      for (const chunk of file.chunks ?? []) {
        await repo.getChunk(chunk);
        used.add(chunk);
      }
  }
  if (!leaks) assert.deepEqual((await repo.chunkIDs()).sort(), [...used].sort());
}

const remove = async (e: Engine, ...ids: string[]) => (await e.planDeletion(ids)).run('one');
const locks = (f: Fixture) => f.memory.list('locks/');

test('deleting a snapshot frees only the data nothing else uses', async t => {
  const f = await fixture(t);
  await f.write('shared.bin', random(3 << 20));
  await f.write('old.bin', random(2 << 20, 7));
  const first = (await backup(f.engine, f)).snapshot;
  await f.write('old.bin', random(2 << 20, 8));
  const second = (await backup(f.engine, f)).snapshot;

  const plan = await f.engine.planDeletion([first.id]);
  assert.ok(plan.bytes >= 2 << 20 && plan.bytes < (2 << 20) + 10_000, String(plan.bytes));
  assert.equal((await f.repo.snapshotIDs()).length, 2, 'planning changes nothing');
  await plan.run('one');

  assert.deepEqual(await f.repo.snapshotIDs(), [second.id]);
  assert.deepEqual(await f.repo.treeIDs(), [second.id]);
  await intact(f);
  assert.deepEqual(await locks(f), []);

  // The manifest stays right without listing storage again.
  const lists = f.memory.lists;
  assert.equal((await backup(f.engine, f)).unchanged, true);
  assert.equal(f.memory.lists, lists);
  assert.equal((await f.engine.verify(1000)).failures?.length, 0);
});

test('IDs cut in two between the pieces of a long file list still count', async t => {
  const f = await fixture(t);
  const hex = (n: number) => createHash('sha256').update(String(n)).digest('hex');
  const save = async (from: number, to: number) => {
    const snapshot: Snapshot = {
      id: newID(),
      time: new Date().toISOString(),
      host: 'one',
      paths: ['/a'],
      stats: emptyStats(),
    };
    const files = Array.from({ length: to - from }, (_, i) => ({
      path: '/a/' + String(from + i).padStart(6, '0'),
      type: 'file' as const,
      mode: 0o644,
      mtime: '2026-01-01T00:00:00Z',
      size: 1000,
      chunks: Array.from({ length: 20 }, (_, j) => hex((from + i) * 20 + j)),
    }));
    await f.repo.saveSnapshot(snapshot, { files });
    return { id: snapshot.id, chunks: new Set(files.flatMap(file => file.chunks)) };
  };
  const old = await save(0, 4000);
  const kept = await save(300, 4300);
  const { chunks: list } = await f.repo.loadTreeIndex(old.id);
  const keptList = (await f.repo.loadTreeIndex(kept.id)).chunks;
  assert.ok(list.length > 3 && keptList.length > 3);
  const plan = await f.engine.planDeletion([old.id]);
  assert.deepEqual(
    [...plan.chunks.keys()].sort(),
    [...old.chunks, ...list].filter(id => !kept.chunks.has(id) && !keptList.includes(id)).sort(),
  );
});

test('the first deletion moves the repository to a version older Frost refuses', async t => {
  const f = await fixture(t);
  await f.write('a', 'one');
  const { snapshot } = await backup(f.engine, f);
  assert.equal((await Repo.open(f.memory, f.repo.key)).info.version, 2);
  await remove(f.engine, snapshot.id);
  const opened = await Repo.open(f.memory, f.repo.key);
  assert.equal(opened.info.version, 3);
  assert.equal(opened.info.id, f.repo.info.id);
  assert.equal(opened.info.created, f.repo.info.created);
  assert.deepEqual(await f.repo.chunkIDs(), []);
  assert.equal((await backup(f.engine, f)).unchanged, false);
  await intact(f);
});

test("another computer uploads again what a deletion removed, and doesn't report it as lost", async t => {
  const f = await fixture(t);
  await f.write('a', random(400_000));
  const mine = (await backup(f.engine, f)).snapshot;
  const other = await another(t, f);
  const otherSnap = (await backup(other, f, 'two')).snapshot;
  await other.verify(100);

  await remove(f.engine, mine.id, otherSnap.id);
  assert.deepEqual(await f.repo.chunkIDs(), []);

  // The other manifest still lists the chunks, and trusts that for a week unless it sees the record.
  const again = await backup(other, f, 'two');
  assert.equal(again.unchanged, false);
  await intact(f);
  const checked = await other.verify(100);
  assert.deepEqual(checked.failures, []);
  assert.equal((await other.refreshSnapshots()).missing, 0);
});

test('a check on another computer accepts chunks deleted while it runs', async t => {
  const f = await fixture(t);
  await f.write('a', random(400_000));
  const mine = (await backup(f.engine, f)).snapshot;
  await f.write('a', random(400_000, 9));
  await backup(f.engine, f);
  const other = await another(t, f);
  await other.verify(0);
  let once = true;
  f.memory.beforeGet = async key => {
    if (!once || !key.startsWith('chunks/')) return;
    once = false;
    await remove(f.engine, mine.id);
  };
  assert.deepEqual((await other.verify(100)).failures, []);
});

test("a chunk that's really lost is still reported after a deletion", async t => {
  const f = await fixture(t);
  await f.write('a', random(400_000));
  const mine = (await backup(f.engine, f)).snapshot;
  await f.write('b', random(400_000, 9));
  await backup(f.engine, f);
  const other = await another(t, f);
  await other.verify(0);
  await remove(f.engine, mine.id);
  const lost = (await f.repo.chunkIDs())[0];
  f.memory.objects.delete(chunkKey(lost));
  assert.ok((await other.verify(100)).failures!.length);
});

test('a deletion stopped at any request can be finished', async t => {
  let steps = 0;
  for (let stop = 0; ; stop++) {
    const f = await fixture(t);
    await f.write('keep', random(300_000));
    await f.write('old', random(300_000, 7));
    const first = (await backup(f.engine, f)).snapshot;
    await f.write('old', random(300_000, 8));
    await backup(f.engine, f);

    // Fails every request after the first `stop`, as if the connection dropped.
    let left = stop;
    const down = () => {
      if (left-- <= 0) throw new Error('connection dropped');
    };
    const { put, putNew, get, list, delete: del } = f.memory;
    const plan = await f.engine.planDeletion([first.id]);
    f.memory.put = async (...args) => (down(), put.apply(f.memory, args));
    f.memory.putNew = async (...args) => (down(), putNew.apply(f.memory, args));
    f.memory.get = async (...args) => (down(), get.apply(f.memory, args));
    f.memory.list = async (...args) => (down(), list.apply(f.memory, args));
    f.memory.delete = async (...args) => (down(), del.apply(f.memory, args));
    const failed = await plan.run('one').then(
      () => false,
      () => true,
    );
    Object.assign(f.memory, { put, putNew, get, list, delete: del });
    await intact(f, true);

    // Both this computer and another can back up straight after, whatever was left.
    await backup(f.engine, f);
    await intact(f, true);
    await remove(f.engine, first.id);
    await intact(f);
    if (!failed) break;
    steps++;
  }
  assert.ok(steps > 10, String(steps));
});

test('a later deletion on another computer finishes one that stopped', async t => {
  const f = await fixture(t);
  await f.write('old', random(300_000, 7));
  const first = (await backup(f.engine, f)).snapshot;
  await f.write('old', random(300_000, 8));
  const second = (await backup(f.engine, f)).snapshot;
  await f.write('old', random(300_000, 9));
  await backup(f.engine, f);
  const plan = await f.engine.planDeletion([first.id]);
  f.memory.delete = async key => {
    if (key.startsWith('chunks/')) throw new Error('stopped');
    f.memory.objects.delete(key);
  };
  await assert.rejects(plan.run('one'), /stopped/);
  f.memory.delete = async key => void f.memory.objects.delete(key);
  await remove(await another(t, f), second.id);
  await intact(f);
  assert.equal((await f.repo.treeIDs()).length, 1);
});

test('deletions and backups on two computers keep out of each other', async t => {
  const f = await fixture(t);
  await f.write('a', random(300_000));
  const first = (await backup(f.engine, f)).snapshot;
  const other = await another(t, f);

  // A deletion started during a backup refuses, and the backup still saves.
  let refused = false;
  other.chunkRead = async () => {
    other.chunkRead = undefined;
    await assert.rejects(remove(f.engine, first.id), LockConflict);
    refused = true;
  };
  const saved = await backup(other, f, 'two');
  assert.ok(refused && !saved.unchanged);
  await intact(f);

  // A backup started during a deletion refuses, or waits when it's told to.
  const hold = await StorageLock.acquire(f.repo, 'delete', { owner: 'x', host: 'three' });
  await assert.rejects(backup(other, f, 'two'), /snapshots are being deleted from three/);
  setTimeout(() => void hold.release(), 30);
  await other.backup({ paths: [f.src], host: 'two', lockWait: 5000 });
  assert.deepEqual(await locks(f), []);
});

test('a backup that lost its lock saves nothing', async t => {
  const f = await fixture(t);
  await f.write('a', random(300_000));
  const first = (await backup(f.engine, f)).snapshot;
  const other = await another(t, f);
  await other.verify(0);
  await f.write('b', 'new');

  // The other computer sleeps through a deletion that needs the data its backup counts on.
  let once = true;
  f.memory.beforePut = async key => {
    if (!once || !key.startsWith('trees/')) return;
    once = false;
    const now = Date.now;
    Date.now = () => now() + lockTiming.stale * 2;
    try {
      await remove(f.engine, first.id);
    } finally {
      Date.now = now;
    }
  };
  await assert.rejects(backup(other, f, 'two'), /paused for too long/);
  f.memory.beforePut = undefined;
  assert.deepEqual(await f.repo.snapshotIDs(), []);
  assert.deepEqual(await f.repo.treeIDs(), []);
  await backup(other, f, 'two');
  await intact(f, true);
});

test('a backup keeps its data when its file list is stored before a deletion looks', async t => {
  const f = await fixture(t);
  await f.write('a', random(300_000));
  const first = (await backup(f.engine, f)).snapshot;
  await f.write('b', 'new');
  const other = await another(t, f);
  let once = true;
  f.memory.beforePut = async key => {
    if (!once || !key.startsWith('snapshots/')) return;
    once = false;
    const now = Date.now;
    Date.now = () => now() + lockTiming.stale * 2;
    try {
      await remove(f.engine, first.id);
    } finally {
      Date.now = now;
    }
  };
  await backup(other, f, 'two');
  assert.equal((await f.repo.snapshotIDs()).length, 1);
  await intact(f);
});

test('locks left by this computer are cleared at once, and by others once stale', async t => {
  const f = await fixture(t);
  await f.write('a', 'one');
  await backup(f.engine, f);
  const owner = f.manifest.getMeta<string>('lock_owner')!;
  await f.repo.putJSON('locks/delete-1', { kind: 'delete', owner, host: 'one', time: new Date().toISOString() });
  await backup(f.engine, f);
  const old = new Date(Date.now() - lockTiming.stale - 1000).toISOString();
  await f.repo.putJSON('locks/delete-2', { kind: 'delete', owner: 'x', host: 'two', time: old });
  await backup(f.engine, f);
  assert.deepEqual(await locks(f), []);
  await f.repo.putJSON('locks/delete-3', { kind: 'delete', owner: 'x', host: 'two', time: new Date().toISOString() });
  await assert.rejects(backup(f.engine, f), LockConflict);
});

test('a deletion stops once its lock is gone', async t => {
  const f = await fixture(t);
  const lock = await StorageLock.acquire(f.repo, 'delete', { owner: 'x', host: 'one' });
  await lock.check();
  f.memory.objects.delete((await locks(f))[0]);
  await assert.rejects(lock.check(), LockLostError);
  await lock.release();
});

test('a computer that sleeps partway through a batch deletes nothing more', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 40; i++) await f.write('old' + i, 'content ' + i);
  const { snapshot } = await backup(f.engine, f);
  const plan = await f.engine.planDeletion([snapshot.id]);
  const now = Date.now;
  t.after(() => void (Date.now = now));
  const remove = f.memory.delete;
  let after = 0;
  let asleep = false;
  f.memory.delete = async key => {
    if (key.startsWith('chunks/')) {
      if (asleep) after++;
      asleep = true;
      Date.now = () => now() + lockTiming.stale * 2;
    }
    return remove.call(f.memory, key);
  };
  await assert.rejects(plan.run('one'), LockLostError);

  // Requests that had already started may finish. None starts after the computer wakes.
  assert.ok(after < 8, String(after));
  assert.ok((await f.repo.chunkIDs()).length >= 30);
  Date.now = now;
  f.memory.delete = remove;
  await (async (e: Engine, id: string) => (await e.planDeletion([id])).run('one'))(f.engine, snapshot.id);
  await intact(f);
});

test('storage that refuses a lock still accepts a backup with nothing to save', async t => {
  const f = await fixture(t);
  await f.write('a', 'one');
  await backup(f.engine, f);
  f.memory.beforePut = async () => {
    throw new Error('storage is full');
  };
  assert.equal((await backup(f.engine, f)).unchanged, true);
  await f.write('a', 'two');
  await assert.rejects(backup(f.engine, f), /storage is full/);
});

test('a full disk gives up the snapshot headers first, so the lock fits', async t => {
  const f = await fixture(t);
  await f.write('a', random(300_000));
  const { snapshot } = await backup(f.engine, f);
  Object.assign(f.memory, { usage: async () => ({ used: 100, quota: 100, readOnly: false, message: '' }) });
  f.memory.beforePut = async () => {
    if (f.memory.objects.has('snapshots/' + snapshot.id)) throw new Error('no space left');
  };
  await remove(f.engine, snapshot.id);
  assert.deepEqual(await f.repo.chunkIDs(), []);
});

test('a damaged file list blocks other deletions until its snapshot goes too', async t => {
  const f = await fixture(t);
  await f.write('a', random(300_000));
  const first = (await backup(f.engine, f)).snapshot;
  await f.write('a', random(300_000, 5));
  const second = (await backup(f.engine, f)).snapshot;
  await f.write('a', random(300_000, 6));
  const third = (await backup(f.engine, f)).snapshot;
  f.memory.objects.delete('trees/' + second.id);
  const before = f.memory.objects.size;
  await assert.rejects(f.engine.planDeletion([first.id]), UnknownNeedsError);
  assert.equal(f.memory.objects.size, before);
  const plan = await f.engine.planDeletion([first.id, second.id]);
  assert.equal(plan.unreadable, 1);
  await plan.run('one');
  assert.deepEqual(await f.repo.snapshotIDs(), [third.id]);
  await intact(f, true);
});

test('old deletion records are dropped and new ones stay', async t => {
  const f = await fixture(t);
  await f.write('a', 'one');
  const { snapshot } = await backup(f.engine, f);
  await f.repo.putJSON('deletions/20200101t000000-aaaaaaaa', { host: 'x', time: '', snapshots: [] });
  await remove(f.engine, snapshot.id);
  const left = await f.memory.list('deletions/');
  assert.equal(left.length, 1);
  assert.match(left[0], /^deletions\/\d{8}t\d{6}-[0-9a-f]{8}$/);
});

test('the retention rule keeps the newest snapshot of each period', () => {
  const now = new Date(2026, 11, 26, 18);
  const snap = (daysAgo: number, hour = 12, paths = ['/a'], host = 'one'): Snapshot => {
    const time = new Date(2026, 11, 26 - daysAgo, hour);
    return { id: `d${daysAgo}h${hour}${paths[0]}${host}`, time: time.toISOString(), host, paths, stats: {} as never };
  };
  const gone = (snaps: Snapshot[], daily: number, weekly = 0, monthly = 0) =>
    expired(snaps, ['one'], { daily, weekly, monthly }, now)
      .map(s => s.id)
      .sort();

  const days = Array.from({ length: 10 }, (_, i) => snap(i));
  assert.deepEqual(gone(days, 0), [], 'no rule keeps everything');
  assert.deepEqual(
    gone(days, 3),
    days
      .slice(3)
      .map(s => s.id)
      .sort(),
  );

  // The last 24 hours stay whole, and an older day keeps its newest.
  const hours = [snap(0, 17), snap(0, 9), snap(1, 20), snap(1, 8), snap(2, 20), snap(2, 8)];
  assert.deepEqual(gone(hours, 3), ['d1h8/aone', 'd2h8/aone']);

  // Days without snapshots don't count, so a computer that was off keeps its history.
  assert.deepEqual(gone([snap(100), snap(200), snap(300)], 3), []);
  // Other computers and other folders are never replaced by this computer's snapshots.
  assert.deepEqual(gone([snap(1), snap(50, 12, ['/b']), snap(60, 12, ['/a'], 'two')], 1), []);
  // The 26th is a Saturday, so its week began on the 21st.
  assert.deepEqual(gone([snap(1), snap(5), snap(6), snap(13)], 0, 2), ['d13h12/aone', 'd5h12/aone']);
  assert.deepEqual(gone([snap(0), snap(20), snap(30), snap(40)], 0, 0, 2), ['d20h12/aone', 'd40h12/aone']);
});
