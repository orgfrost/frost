// Tests `frost delete`, deleting old snapshots after a backup, `frost status --json` and notifications for failed
// scheduled backups, against an in-memory repository.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import * as config from '../../src/core/config.js';
import { Key } from '../../src/core/crypto.js';
import { Repo } from '../../src/core/repo.js';
import { execute } from '../../src/cli/index.js';
import type { Hooks } from '../../src/cli/context.js';
import { Memory } from '../support.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'frost-delete-test-'));
  const src = path.join(root, 'src');
  for (const dir of ['src', 'config', 'cache']) await mkdir(path.join(root, dir));
  const saved = { config: process.env.FROST_CONFIG_DIR, cache: process.env.FROST_CACHE_DIR };
  process.env.FROST_CONFIG_DIR = path.join(root, 'config');
  process.env.FROST_CACHE_DIR = path.join(root, 'cache');
  t.after(async () => {
    for (const [name, value] of [
      ['FROST_CONFIG_DIR', saved.config],
      ['FROST_CACHE_DIR', saved.cache],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });

  const mem = new Memory();
  const key = Key.fromMaster(Buffer.alloc(32));
  await writeFile(config.keyPath(), key.phrase() + '\n', { mode: 0o600 });
  const repo = await Repo.init(mem, key);
  const cfg = config.defaultConfig();
  cfg.paths = [src];
  cfg.storage.backend = 'local';
  cfg.storage.local.path = path.join(root, 'store');
  await config.save(cfg);

  const state = { host: 'desk', now: new Date(2026, 9, 17, 12, 0), notes: [] as string[][], waited: async () => {} };
  const hooks: Partial<Hooks> = {
    backend: () => mem,
    syncSchedule: async () => {},
    scheduleKind: async () => 'test scheduler',
    scheduleInstalled: async () => true,
    scheduledDue: async () => true,
    clock: () => state.now,
    wait: () => state.waited(),
    syncLater: () => undefined,
    bootTime: () => 0,
    hostname: () => state.host,
    notify: async (...note) => void state.notes.push(note),
    latestRelease: async () => {
      throw new Error('no network in tests');
    },
  };

  // Input means a terminal is there to ask in.
  const run = async (args: string[], input?: string) => {
    let stdout = '';
    let stderr = '';
    const code = await execute(args, {
      input: input ?? '',
      inputTTY: input !== undefined,
      write: s => void (stdout += s),
      error: s => void (stderr += s),
      hooks,
    });
    return { code, stdout, stderr };
  };
  const ids = async () =>
    (await repo.snapshots()).sort((a, b) => Date.parse(a.time) - Date.parse(b.time)).map(s => s.id);
  let count = 0;
  const backup = async (...args: string[]) => {
    await writeFile(path.join(src, 'file'), 'version ' + ++count);
    return run(['backup', ...args]);
  };
  return { root, src, mem, repo, cfg, state, run, ids, backup };
}

test('delete shows what goes, asks and deletes', async t => {
  const f = await fixture(t);
  await f.backup();
  await f.backup();
  await f.backup();
  const [first, second, third] = await f.ids();

  const dry = await f.run(['delete', first.slice(0, -5), '-n']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /delete, dry run/);
  assert.match(dry.stdout, /Nothing was deleted\. Run without the --dry-run flag to delete\./);
  assert.equal((await f.ids()).length, 3);

  for (const answer of ['\n', 'n\n']) {
    const declined = await f.run(['delete', first], answer);
    assert.equal(declined.code, 1);
    assert.match(declined.stdout, /Delete 1 snapshot\? This can't be undone\. \[y\/N\]/);
  }
  assert.equal((await f.ids()).length, 3);

  const done = await f.run(['delete', first], 'y\n');
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /Deleted 1 snapshot and freed about \d+ B\./);
  assert.deepEqual(await f.ids(), [second, third]);

  // The newest and the last one get a warning of their own.
  assert.match((await f.run(['delete', third, '-n'])).stdout, /▲ {2}newest/);
  const all = await f.run(['delete', second, third, second, '-y']);
  assert.match(all.stdout, /▲ {2}nothing left/);
  assert.match(all.stdout, /Deleted 2 snapshots/);
  assert.deepEqual(
    [...f.mem.objects.keys()].filter(k => !k.startsWith('deletions/')),
    ['frost.repo'],
  );
  assert.match((await f.run(['status'])).stdout, /No snapshots yet/);
  assert.equal((await f.backup()).code, 0);
});

test('delete takes only IDs, and asks for --yes without a terminal', async t => {
  const f = await fixture(t);
  await f.backup();
  await f.backup();
  const [first] = await f.ids();
  for (const [args, message] of [
    [[], /say which snapshots to delete/],
    [[first], /add --yes/],
    [['latest', '-y'], /isn't an ID/],
    [['3 days ago', '-y'], /isn't an ID/],
    [['2026-09-20', '-y'], /isn't an ID/],
    [['nothing-like-this', '-y'], /no snapshot has the ID/],
    [['', '-y'], /no snapshot has the ID/],
    [[first, 'nothing', '-y'], /no snapshot has the ID "nothing"/],
  ] as [string[], RegExp][]) {
    const result = await f.run(['delete', ...args]);
    assert.equal(result.code, 1, args.join());
    assert.match(result.stderr, message);
  }
  assert.equal((await f.ids()).length, 2);
});

test('delete names the other computer, and warns before older versions lose access', async t => {
  const f = await fixture(t);
  await f.backup();
  f.state.host = 'laptop';
  await f.backup();
  f.state.host = 'desk';
  await f.backup();
  const [, laptop, newest] = await f.ids();
  const first = await f.run(['delete', laptop, '-y']);
  assert.match(first.stdout, /laptop \(not this computer\)/);
  assert.match(first.stdout, /Every computer that shares this storage needs this version/);
  f.state.host = 'laptop';
  await f.backup();
  assert.doesNotMatch((await f.run(['delete', newest, '-n'])).stdout, /Every computer/);
});

test('a deletion that stopped is finished by asking again', async t => {
  const f = await fixture(t);
  await f.backup();
  await f.backup();
  const [first] = await f.ids();
  const remove = f.mem.delete;
  f.mem.delete = async key => {
    if (key.startsWith('chunks/')) throw new Error('connection dropped');
    return remove.call(f.mem, key);
  };
  const stopped = await f.run(['delete', first, '-y']);
  assert.equal(stopped.code, 1);
  f.mem.delete = remove;
  assert.equal((await f.ids()).length, 1);
  const again = await f.run(['delete', first, '-y']);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, /only partly there/);
  assert.equal((await f.repo.treeIDs()).length, 1);
});

test('old snapshots go after a backup, by the keep settings', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 4; i++) await f.backup();
  const before = await f.ids();
  const set = (await f.run(['config', 'set', 'keep.daily', '1'])).stdout;
  assert.match(set, /keeps 1 daily/);
  assert.match(set, /update Frost on all of them/);
  assert.equal((await f.run(['config', 'set', 'keep.daily', 'x'])).code, 1);

  // Two days later, only the newest snapshot of the earlier day is spare, and the last 24 hours stay whole.
  f.state.now = new Date(Date.now() + 2 * 86400e3);
  const dry = await f.run(['backup', '--dry-run']);
  assert.match(dry.stdout, /old +3 snapshots to delete \(keeping 1 daily\):/);
  assert.deepEqual(await f.ids(), before);

  // A backup of other folders never touches them.
  await f.backup('--exclude', 'nothing');
  assert.equal((await f.ids()).length, 5);
  const done = await f.backup();
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /old +5 snapshots deleted, about [\d.]+ k?B freed \(keeping 1 daily\)/);
  assert.equal((await f.ids()).length, 1);
  assert.match((await f.run(['status'])).stdout, /keeping +1 daily\n/);
});

test("a problem with old snapshots doesn't fail the backup", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 3; i++) await f.backup();
  await f.run(['config', 'set', 'keep.daily', '1']);
  f.state.now = new Date(Date.now() + 2 * 86400e3);
  await f.repo.putJSON('locks/backup-1', {
    kind: 'backup',
    owner: 'x',
    host: 'laptop',
    time: new Date().toISOString(),
  });
  const busy = await f.backup();
  assert.equal(busy.code, 0, busy.stderr);
  assert.match(busy.stdout, /not deleted yet, another computer is using the storage/);
  assert.equal((await f.ids()).length, 4);

  // A scheduled run waits for its turn.
  f.state.waited = async () => void (await f.mem.delete('locks/backup-1'));
  const turn = await f.run(['backup', '--scheduled', '--log-file', path.join(f.root, 'log')]);
  assert.equal(turn.code, 0, turn.stderr);
  assert.match(turn.stdout, /old +3 snapshots deleted/);
});

test('status --json prints only JSON, even when the storage is missing', async t => {
  const f = await fixture(t);
  await f.backup();
  await f.backup();
  const result = await f.run(['status', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.last_backup.ok, true);
  assert.equal(status.health.ok, true);
  assert.deepEqual(
    status.snapshots.map((s: { id: string }) => s.id),
    (await f.ids()).reverse(),
  );
  assert.equal(status.snapshots[0].this_computer, true);
  assert.ok(['scheduled', 'soon', 'overdue'].includes(status.next_backup.state));

  // A note about config.toml changing goes to stderr.
  f.cfg.schedule.every = 'hourly';
  await config.save(f.cfg);
  JSON.parse((await f.run(['status', '--json'])).stdout);

  f.mem.objects.delete('frost.repo');
  const failed = await f.run(['status', '--json']);
  assert.equal(failed.code, 1);
  assert.match(JSON.parse(failed.stdout).error, /no Frost repository/);
});

test('failed scheduled backups notify once a day until one works', async t => {
  const f = await fixture(t);
  const info = f.mem.objects.get('frost.repo')!;
  const scheduled = () => f.run(['backup', '--scheduled', '--log-file', path.join(f.root, 'log')]);
  f.mem.objects.delete('frost.repo');
  assert.equal((await f.run(['backup'])).code, 1);
  assert.equal(f.state.notes.length, 0, 'a backup by hand already shows its error');

  assert.equal((await scheduled()).code, 1);
  assert.equal((await scheduled()).code, 1);
  assert.equal(f.state.notes.length, 1);
  assert.equal(f.state.notes[0][0], 'Frost backup failed');
  assert.match(f.state.notes[0][1], /no Frost repository.*\. Run frost status for details\.$/);

  f.state.now = new Date(f.state.now.getTime() + 24 * 3600e3);
  await scheduled();
  assert.equal(f.state.notes.length, 2);

  f.mem.objects.set('frost.repo', info);
  await writeFile(path.join(f.src, 'a'), 'a');
  assert.equal((await scheduled()).code, 0);
  f.mem.objects.delete('frost.repo');
  await scheduled();
  assert.equal(f.state.notes.length, 3);
  await f.run(['config', 'set', 'notify.failed', 'false']);
  f.state.now = new Date(f.state.now.getTime() + 48 * 3600e3);
  await scheduled();
  assert.equal(f.state.notes.length, 3);
});
