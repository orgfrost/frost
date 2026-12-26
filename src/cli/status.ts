// `frost status` shows the last backup, the next scheduled run, repository health, updates and recent snapshots. If the
// storage can't be opened, it still shows what went wrong.

import * as config from '../core/config.js';
import { errorMessage } from '../core/errors.js';
import { computers, newestFirst, sameHost, shortOf, shorten, type Snapshot } from '../core/snapshot.js';
import { ago, localTime } from '../core/time.js';
import { goneText, keepsAll, unreadableText, type Engine, type LastRun } from '../engine/index.js';
import * as update from '../platform/update.js';
import { humanBytes, printable, truncate, width as cells } from '../ui/text.js';
import { earlierHint, earlierText, missingList, readUsage, usageNotice } from './backup.js';
import { Context } from './context.js';
import { keepText } from './delete.js';
import { Block, humanCount, inTime, plural } from './format.js';
import { loadKnown, movable, repositoryParts, StorageError } from './known.js';
import { loadRuns, nextBackup } from './runs.js';
import { running } from './sync.js';
import { updateSummary, updateStatePath } from './update.js';

// Returns the next-backup row and how bad it is, where 0 is fine, 1 is a warning and 2 is a failure. The next backup
// follows the schedule's calendar, by the same rules scheduled runs use, so a backup by hand doesn't move it.
async function nextRun(ctx: Context, cfg: config.Config): Promise<[string, number]> {
  if (!cfg.schedule.enabled)
    return [
      ctx.fmt.dim('automatic backups are off (') + 'frost config set schedule.enabled true' + ctx.fmt.dim(')'),
      0,
    ];
  let times;
  try {
    times = config.times(cfg.schedule);
  } catch (err) {
    return [ctx.fmt.error(errorMessage(err)), 2];
  }
  if (!(await ctx.hooks.scheduleInstalled()))
    return [ctx.fmt.caution('scheduled job missing; run `frost init` or `frost config set schedule.enabled true`'), 1];
  const how = ctx.fmt.dim('  ' + cfg.schedule.every + ' via ' + (await ctx.hooks.scheduleKind()));
  const now = ctx.hooks.clock();
  const next = nextBackup(times, cfg.schedule.catch_up, await loadRuns(), now);
  if (next === 'soon') return ['soon' + how, 0];
  return ['~' + (next === 'overdue' ? next : inTime(next.getTime(), now.getTime())) + how, 0];
}

// Prints the snapshot table and closes the block. It shows the latest 10 unless `all` is set. When several computers
// share the storage, a last column names the computer. A terminal of `columns` cells too narrow for it gets tighter
// columns without `new`, so rows don't wrap.
export function printSnapshots(
  block: Block,
  snaps: Snapshot[],
  short: Map<string, string>,
  all: boolean,
  columns = 0,
): void {
  if (!snaps.length) {
    block.close('No snapshots yet. Run ' + block.fmt.bold('frost backup') + '.');
    return;
  }
  const shown = all ? snaps : snaps.slice(0, 10);
  const width = shown.reduce((w, s) => Math.max(w, shortOf(short, s.id).length), 'snapshot'.length);
  const shared = computers(snaps).length > 1;
  const widest = Math.max(...shown.map(s => cells(printable(s.host))), 'computer'.length);
  const rail = 3;
  const narrow = shared && columns > 0 && rail + width + 16 + 8 + 9 + 9 + widest + 5 * 4 > columns;
  const gap = narrow ? '  ' : '    ';
  const row = (id: string, taken: string, files: string, size: string, newer: string, computer: string) => {
    const cols = [id.padEnd(width), taken.padEnd(16), files.padStart(8), size.padStart(9)];
    if (!narrow) cols.push(newer.padStart(9));
    if (!shared) return cols.join(gap);
    const left = cols.join(gap) + gap;
    return left + (narrow ? truncate(computer, Math.max(columns - rail - left.length, 'computer'.length)) : computer);
  };

  block.section('snapshots');
  block.gap();
  block.line(block.fmt.dim(row('snapshot', 'taken', 'files', 'size', 'new', 'computer')));
  shown.forEach(s =>
    block.line(
      row(
        shortOf(short, s.id),
        localTime(s.time),
        humanCount(s.stats.files),
        humanBytes(s.stats.bytes),
        humanBytes(s.stats.new_bytes),
        printable(s.host),
      ),
    ),
  );
  if (shown.length < snaps.length) {
    block.line(block.fmt.dim('+' + (snaps.length - shown.length)));
    block.gap();
    block.close('See all snapshots with ' + block.fmt.bold('frost status --all'));
  } else block.close();
}

// `frost status --json`

const toJSON = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

// Says when the next backup runs. `time` is only set for one that's ahead.
async function nextJSON(ctx: Context, cfg: config.Config): Promise<{ state: string; time: string | null }> {
  if (!cfg.schedule.enabled) return { state: 'off', time: null };
  let times;
  try {
    times = config.times(cfg.schedule);
  } catch {
    return { state: 'invalid', time: null };
  }
  if (!(await ctx.hooks.scheduleInstalled())) return { state: 'missing', time: null };
  const next = nextBackup(times, cfg.schedule.catch_up, await loadRuns(), ctx.hooks.clock());
  return typeof next === 'string' ? { state: next, time: null } : { state: 'scheduled', time: next.toISOString() };
}

// Prints everything `frost status` shows, always with every snapshot. Scripts depend on these names, so they only ever
// gain fields. Times are UTC and sizes are bytes.
async function printJSON(ctx: Context, cfg: config.Config, engine: Engine): Promise<void> {
  const { snaps, missing, unreadable } = await engine.refreshSnapshots(ctx.signal);
  const last = engine.lastBackup();
  const check = engine.lastVerify();
  const used = await readUsage(engine.repo.backend, ctx.signal);
  const own = engine.ownHosts(ctx.hooks.hostname());
  ctx.fmt.write(
    toJSON({
      version: ctx.version,
      storage: {
        name: String(engine.repo.backend),
        used_bytes: used?.used ?? null,
        quota_bytes: used?.quota || null,
        message: used?.message || null,
      },
      last_backup: last
        ? {
            ok: !last.error,
            time: last.time,
            snapshot: last.snapshot_id ?? null,
            unchanged: !!last.unchanged,
            skipped: last.skipped ?? 0,
            kept: last.kept ?? 0,
            not_found: last.missing ?? [],
            error: last.error ?? null,
          }
        : null,
      last_scheduled_error: await scheduledFailure(ctx, last),
      next_backup: await nextJSON(ctx, cfg),
      health: check
        ? {
            ok: !check.failures?.length,
            time: check.time,
            checked: check.checked,
            known: !!check.known,
            problems: check.failures ?? [],
          }
        : null,
      missing_snapshots: missing,
      unreadable_snapshots: unreadable,
      snapshots: snaps.sort(newestFirst).map(s => ({
        id: s.id,
        time: s.time,
        computer: s.host,
        this_computer: own.some(name => sameHost(name, s.host)),
        paths: s.paths,
        files: s.stats.files,
        bytes: s.stats.bytes,
        new_bytes: s.stats.new_bytes,
      })),
    }),
  );
}

// Returns why the last scheduled run failed, when it failed before it reached the backups.
async function scheduledFailure(
  ctx: Context,
  last: LastRun | undefined,
): Promise<{ time: string; error: string } | null> {
  const runs = await loadRuns();
  const run = runs.run;
  if (!run?.scheduled || run.ok || running(ctx, runs)) return null;
  if (last && Date.parse(last.time) >= Date.parse(run.started)) return null;
  return { time: run.finished ?? run.started, error: run.error || 'it stopped before it finished' };
}

export async function runStatus(ctx: Context, verify: boolean, all: boolean, json = false): Promise<void> {
  // If the storage can't be opened, shows why and whether the last backup failed too, then fails.
  let app;
  try {
    app = await ctx.openApp();
  } catch (err) {
    if (json) ctx.fmt.write(toJSON({ version: ctx.version, error: errorMessage(err) }));
    if (json || !(err instanceof StorageError)) throw err;
    const block = ctx.fmt.block();
    block.open('Frost', ctx.version);
    block.gap();
    block.failRow('storage', ctx.fmt.error('problem: ') + ctx.fmt.errorText(err));
    const known = await loadKnown();
    if (known.failed)
      block.failRow(
        'last backup',
        ctx.fmt.error('failed ') + ago(known.failed.time) + ctx.fmt.dim(", it couldn't open the storage either"),
      );
    block.gap();
    throw new Error("can't open your backups");
  }

  try {
    const engine = app.engine;
    if (json) {
      const checked = verify && (await engine.verify(app.cfg.verify.sample || 20, true, ctx.signal));
      await printJSON(ctx, app.cfg, engine);
      if (checked && checked.failures?.length) throw new Error('verification failed');
      return;
    }
    const fmt = ctx.fmt;
    const block = fmt.block();
    let verifyFailed = false;
    block.open(
      'Frost',
      ctx.version + '  ' + printable(String(engine.repo.backend)) + '  key ' + engine.repo.key.fingerprint(),
    );
    block.gap();

    // --verify checks a sample now. A failure is reported at the end, after the rest of the status.
    if (verify) {
      const n = app.cfg.verify.sample || 20;
      fmt.write(fmt.railed(fmt.dim(`Checking ${n} random chunks... `)));
      try {
        const result = await engine.verify(n, true, ctx.signal);
        verifyFailed = !!result.failures?.length;
      } catch (err) {
        fmt.write('\n');
        throw err;
      }
      fmt.write(fmt.dim('done') + '\n');
      block.gap();
    }

    const { snaps, missing, unreadable } = await engine.refreshSnapshots(ctx.signal);
    snaps.sort(newestFirst);
    const short = shorten(snaps);
    const last = engine.lastBackup();

    if (!last) block.row('last backup', fmt.dim('never'));
    else if (last.error)
      block.failRow('last backup', fmt.error('failed') + ' ' + ago(last.time) + ': ' + printable(last.error));
    else if (last.missing?.length || last.skipped || last.kept) {
      const buts: string[] = [];
      if (last.missing?.length) buts.push('not found: ' + missingList(last.missing));
      if (last.skipped) buts.push(`${last.skipped} items couldn't be read`);
      if (last.kept) buts.push(`${last.kept} busy files kept their previous copy`);
      block.warnRow(
        'last backup',
        fmt.caution('ok, but ' + buts.join('; ') + ' ') +
          ago(last.time) +
          fmt.dim('  ' + shortOf(short, last.snapshot_id ?? '')),
      );
    } else if (last.unchanged)
      block.row(
        'last backup',
        fmt.good('ok ') + ago(last.time) + fmt.dim(', nothing new since ' + shortOf(short, last.snapshot_id ?? '')),
      );
    else
      block.row(
        'last backup',
        fmt.good('ok ') + ago(last.time) + fmt.dim('  ' + shortOf(short, last.snapshot_id ?? '')),
      );

    // A scheduled run that failed before it reached the backups left no trace in the row above.
    const failed = await scheduledFailure(ctx, last);
    if (failed)
      block.failRow(
        'scheduled',
        fmt.error('last run failed') + ' ' + ago(failed.time) + ': ' + fmt.errorText(failed.error),
      );

    const [next, level] = await nextRun(ctx, app.cfg);
    if (level === 2) block.failRow('next backup', next);
    else if (level === 1) block.warnRow('next backup', next);
    else block.row('next backup', next);

    const lastCheck = engine.lastVerify();
    if (!lastCheck) block.row('health', fmt.dim('not checked yet'));
    else if (!lastCheck.failures?.length)
      block.row('health', fmt.good('ok ') + `${lastCheck.checked} objects checked ${ago(lastCheck.time)}`);
    else if (lastCheck.known)
      block.warnRow(
        'health',
        fmt.caution(earlierText(lastCheck.failures.length)) +
          `, checked ${ago(lastCheck.time)}` +
          lastCheck.failures.map(s => '\n' + printable(s)).join('') +
          '\n' +
          fmt.dim(earlierHint),
      );
    else
      block.failRow(
        'health',
        fmt.error(`${lastCheck.failures.length} of ${lastCheck.checked} checks failed`) +
          ' ' +
          ago(lastCheck.time) +
          lastCheck.failures.map(s => '\n' + printable(s)).join('') +
          '\n' +
          fmt.dim('Run a new backup to upload missing data, followed by `frost status --verify`.'),
      );

    const [updates, warn] = updateSummary(app.cfg, await update.loadState(updateStatePath()), ctx.version);
    if (warn) block.warnRow('updates', fmt.caution(printable(updates)));
    else block.row('updates', printable(updates));

    // With several computers, this row covers only the one it's shown on.
    const own = engine.ownHosts(ctx.hooks.hostname());
    const shared = computers(snaps).length > 1;
    const mine = shared ? snaps.filter(s => own.some(name => sameHost(name, s.host))) : snaps;
    if (mine.length)
      block.row(
        'protected',
        `${humanCount(mine[0].stats.files)} files, ${humanBytes(mine[0].stats.bytes)}, in ${plural(mine.length, 'snapshot')}` +
          (shared ? fmt.dim(' from this computer') : ''),
      );
    else if (shared) block.row('protected', fmt.dim('no snapshots from this computer yet'));

    if (!keepsAll(app.cfg.keep)) block.row('keeping', keepText(app.cfg.keep));

    // Storage that reports its use gets a row, which leads with the storage's warning when it has one.
    const used = await readUsage(engine.repo.backend, ctx.signal);
    if (used) {
      const amount = humanBytes(used.used) + (used.quota ? ' of ' + humanBytes(used.quota) : '') + ' used';
      if (used.message) block.warnRow('storage', fmt.caution(usageNotice(used)) + '\n' + fmt.dim(amount));
      else block.row('storage', amount);
    }

    if (unreadable.length)
      block.warnRow(
        'unreadable',
        fmt.caution(unreadableText(unreadable)) +
          '\n' +
          fmt.dim('Left out of the list below. Other snapshots still work.'),
      );

    // `missing` counts snapshots the manifest knew about that storage no longer has.
    if (missing)
      block.warnRow(
        'missing',
        fmt.caution(goneText(missing) + '.') +
          (movable(app.cfg.storage)
            ? '\n' +
              fmt.dim(
                'If you moved your backup repository, ensure all components (' +
                  repositoryParts +
                  ') are transferred to ' +
                  String(engine.repo.backend) +
                  '.',
              )
            : ''),
      );

    block.gap();
    printSnapshots(block, snaps, short, all, ctx.width);
    if (verifyFailed) throw new Error('verification failed');
  } finally {
    await app.close();
  }
}
