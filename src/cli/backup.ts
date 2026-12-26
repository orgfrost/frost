// `frost backup` runs the engine, prints the result block and spot-checks a sample of stored objects. Scheduled runs
// first check that a backup is due, keep a log and check for updates afterwards. A backup by hand asks first when a
// scheduled one starts soon or just finished.

import { lstat } from 'node:fs/promises';
import path from 'node:path';
import * as config from '../core/config.js';
import { causes, errorCode, errorMessage } from '../core/errors.js';
import { shorten, shortOf, compare } from '../core/snapshot.js';
import type { Backend, Usage } from '../core/storage.js';
import { ago, localTime } from '../core/time.js';
import {
  changesNone,
  type BackupResult,
  type Changes,
  type Engine,
  type Progress,
  type VerifyResult,
} from '../engine/index.js';
import { existing, openRoot, sameFile, type RootFile } from '../platform/fs-root.js';
import { humanBytes, printable, sentence, strip, truncateLeft } from '../ui/text.js';
import { Context, errBusy, type App, type LogFile } from './context.js';
import { deleteExpired, expiredSnapshots, keepText } from './delete.js';
import { Block, Format, humanCount, logStamp, nativePath, plural, relative, statusLine, tildify } from './format.js';
import { StorageError, rememberFailure } from './known.js';
import { Prompter, requireConfirmation } from './prompt.js';
import { loadRuns, nearby, rememberFinish, rememberStart, shouldNotify } from './runs.js';
import { reconcileFromRun, running, storageNotes } from './sync.js';
import { autoUpdate } from './update.js';

interface BackupFlags {
  paths: string[];
  exclude: string[];
  dryRun: boolean;
  noVerify: boolean;
  scheduled: boolean;
  logFile: string;
}

// Running a backup

export async function runBackup(ctx: Context, flags: BackupFlags): Promise<void> {
  if (flags.logFile && !flags.scheduled) throw new Error('--log-file requires --scheduled');

  // Only a full backup counts towards the schedule. A scheduled run decides first, then brings its job in line with
  // `config.toml` where it can, which installs the job anew and would otherwise count as covering this run. A run that
  // isn't due leaves no other trace, writing no log and skipping the update check.
  const full = !flags.dryRun && !flags.paths.length && !flags.exclude.length;
  if (flags.scheduled && full) {
    const due = await ctx.hooks.scheduledDue(ctx.hooks.clock());
    const synced = await reconcileFromRun(ctx);
    if (synced) ctx.fmt.write(logStamp() + synced + '\n');
    if (!due) return;
  }

  let runID = '';
  let log: LogCopy | undefined;
  let error: unknown;
  try {
    if (flags.scheduled) {
      log = await startLog(ctx, flags.logFile);
      ctx.fmt.write(logStamp() + 'scheduled backup starting\n');
      if (full) runID = await rememberStart(true, ctx.hooks.clock());
      for (const line of await storageNotes(ctx)) ctx.fmt.write(logStamp() + line + '\n');
    }
    const asked = !flags.scheduled && full && ctx.inputTTY ? await confirmNearSchedule(ctx) : undefined;

    // Remembers a storage failure so `frost status` can show it. A backup by hand records its start once it has the
    // backups to itself.
    let app: App;
    try {
      app = await openForBackup(ctx, flags.scheduled);
    } catch (err) {
      if (err instanceof StorageError) await rememberFailure(err);
      if (err === errBusy && !flags.scheduled) throw await busy(ctx);
      throw err;
    }
    if (full && !flags.scheduled) runID = await rememberStart(false, ctx.hooks.clock());

    try {
      await backUp(ctx, app, flags, asked);
    } finally {
      await app.close();
    }
  } catch (err) {
    error = err;
    throw err;
  } finally {
    // A scheduled run logs its error, then checks for updates. Closing the log copy puts the original formatter back
    // with the block state, so the error line still knows whether to close a block.
    try {
      if (runID) await rememberFinish(runID, !error, ctx.hooks.clock(), error ? errorMessage(error) : undefined);
      if (flags.scheduled) {
        if (log && error) log.add(strip(ctx.fmt.errorLine(error, ctx.fmt.blockOpen)) + '\n\n');
        if (full && error) await notifyFailure(ctx, error);
        await autoUpdate(ctx);
      }
    } finally {
      await log?.close();
    }
  }
}

// Shows a desktop notification for a failed scheduled backup, which nobody is watching. One that can't be shown changes
// nothing, since the log and `frost status` have the error too.
async function notifyFailure(ctx: Context, error: unknown): Promise<void> {
  try {
    if (!(await config.loadFile()).notify.failed || !(await shouldNotify(ctx.hooks.clock()))) return;
    const reason = printable(errorMessage(error).split('\n')[0]).slice(0, 200);
    await ctx.hooks.notify('Frost backup failed', sentence(reason) + ' Run frost status for details.');
  } catch {}
}

// Runs the backup on the open backups and prints its block, continuing the block `asked` opened when there is one.
async function backUp(ctx: Context, app: App, flags: BackupFlags, asked?: Prompter): Promise<void> {
  const { cfg, engine } = app;
  const block = asked ?? ctx.fmt.block();
  if (!asked) block.open(flags.dryRun ? 'dry run' : 'backup', printable(String(engine.repo.backend)));

  const progress = !flags.scheduled && ctx.outputTTY && ctx.ansiOK ? progressLine(ctx) : undefined;
  let res: BackupResult;
  try {
    res = await engine.backup(
      {
        paths: flags.paths.length ? flags.paths : cfg.paths.map(config.expand),
        exclude: [...cfg.exclude.map(config.expand), ...flags.exclude],
        dryRun: flags.dryRun,
        host: ctx.hooks.hostname(),
        lockWait: flags.scheduled ? scheduledLockWait : 0,
        progress,
      },
      ctx.signal,
    );
  } catch (err) {
    // On macOS, a permission error anywhere in the cause chain gets a Full Disk Access hint.
    const denied = [...causes(err)].some(reason => ['EACCES', 'EPERM'].includes(errorCode(reason) ?? ''));
    if (process.platform === 'darwin' && denied)
      throw new Error(errorMessage(err) + '\n\n' + accessHint(flags.scheduled), { cause: err });
    throw err;
  } finally {
    if (progress) ctx.fmt.write('\r\x1b[K');
  }

  const short = shorten([...engine.manifest!.snapshots().values()]);
  const full = !flags.paths.length && !flags.exclude.length;
  if (flags.dryRun) {
    const old = full ? expiredSnapshots(ctx, engine, cfg.keep) : [];
    const list = old.map(s => shortOf(short, s.id)).join('\n');
    printDryRun(
      block,
      res,
      short,
      old.length ? `${plural(old.length, 'snapshot')} to delete (keeping ${keepText(cfg.keep)}):\n${list}` : '',
    );
    return;
  }
  block.gap();
  printBackup(block, res);
  if (cfg.verify.sample > 0 && !flags.noVerify) await spotCheck(ctx, block, engine, cfg.verify.sample, res.unchanged);
  if (full) await deleteExpired(ctx, block, engine, cfg.keep, flags.scheduled);

  // Storage that reports its use can warn that it's nearly full.
  const used = await readUsage(engine.repo.backend, ctx.signal);
  if (used?.message) block.warnRow('storage', ctx.fmt.caution(usageNotice(used)));

  const id = ctx.fmt.bold(shortOf(short, res.snapshot.id));
  block.gap();
  block.close(
    res.unchanged
      ? ctx.fmt.good('Already backed up.') +
          ' No changes detected since snapshot ' +
          id +
          ', saved ' +
          ago(res.snapshot.time) +
          '.'
      : ctx.fmt.good('Saved') + ' snapshot ' + id,
  );
}

// Redraws the progress line at most every 100 ms.
function progressLine(ctx: Context): (p: Progress) => void {
  let last = 0;
  return p => {
    if (Date.now() - last < 100) return;
    last = Date.now();
    const name = truncateLeft(printable(tildify(nativePath(p.path))), 40);
    statusLine(
      ctx.fmt.write,
      ctx.fmt.railed(
        `${humanCount(p.files)} files, ${humanBytes(p.bytes)} scanned, ${humanBytes(p.newBytes)} new  ${ctx.fmt.dim(name)}`,
      ),
      ctx.width,
    );
  };
}

// Spot-checks a random sample of stored objects. An unchanged backup reuses the last check unless a new one is due.
async function spotCheck(
  ctx: Context,
  block: Block,
  engine: Engine,
  sample: number,
  unchanged: boolean,
): Promise<void> {
  const fmt = ctx.fmt;
  const last = engine.lastVerify();
  if (last && unchanged && !engine.verifyDue()) {
    if (last.known) {
      earlierProblems(block, last);
      return;
    }
    block.row('verified', fmt.good('ok ') + `${ago(last.time)}, ${last.checked} objects checked`);
    return;
  }

  let result;
  try {
    result = await engine.verify(sample, false, ctx.signal);
  } catch (err) {
    block.failRow('verified', "couldn't run: " + errorMessage(err));
    throw new Error("verification couldn't complete: " + errorMessage(err), { cause: err });
  }
  if (!result.failures?.length) {
    block.row('verified', fmt.good('ok') + fmt.dim(`, ${result.checked} random objects re-downloaded and checked`));
    return;
  }

  // This backup did its job when an earlier check already reported every failure. Failing each one from then on would
  // hide new problems, so it warns instead.
  if (result.known) {
    earlierProblems(block, result);
    return;
  }
  block.failRow(
    'verified',
    fmt.error('failed') + `, ${result.failures.length} of ${result.checked} checks didn't pass:`,
  );
  result.failures.forEach(failure => block.row('', '  ' + printable(failure)));
  throw new Error('verification failed, see `frost status`');
}

// How `backup` and `status` word problems that earlier checks found and nothing has repaired.
export const earlierText = (n: number) => (n === 1 ? '1 earlier problem remains' : `${n} earlier problems remain`);
export const earlierHint =
  'Snapshots that need this data restore without it. If the files are on this computer again, `frost backup` repairs it.';

// Warns about them after a backup, which did its own job.
function earlierProblems(block: Block, result: VerifyResult): void {
  const failures = result.failures ?? [];
  block.warnRow(
    'verified',
    block.fmt.caution(earlierText(failures.length) + ':') +
      failures.map(failure => '\n  ' + printable(failure)).join('') +
      '\n' +
      block.fmt.dim(earlierHint),
  );
}

// Opening the backups

// Scheduled runs often start as the computer wakes, before its network is back, so they retry storage for about 5
// minutes. They also wait up to an hour for another Frost process to finish with the backups, such as a backup started
// by hand.
const offlineWaits = [10, 20, 40, 80, 150].map(s => s * 1000);
const scheduledLockWait = 3600e3;
const offlineCodes = [
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  // Matches a storage folder that isn't there yet, like a drive or share that isn't mounted.
  'ENOMEDIUM',
];

// Checks whether an error, or one behind it, says the storage couldn't be reached at all.
const offline = (err: unknown): boolean =>
  [...causes(err)].some(reason => offlineCodes.includes(errorCode(reason) ?? ''));

async function openForBackup(ctx: Context, scheduled: boolean): Promise<App> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await ctx.openApp(scheduled ? scheduledLockWait : undefined);
    } catch (err) {
      if (!scheduled || attempt >= offlineWaits.length || !offline(err)) throw err;
      await ctx.hooks.wait(offlineWaits[attempt], ctx.signal);
    }
  }
}

// Before a full backup by hand in a terminal, mentions a scheduled backup that starts soon or just finished and asks
// whether to go ahead. Returns the open block, or nothing when there was nothing to ask. Settings or records it can't
// read mean not asking.
async function confirmNearSchedule(ctx: Context): Promise<Prompter | undefined> {
  const now = ctx.hooks.clock();
  let near;
  let title;
  try {
    const cfg = await config.load();
    if (!cfg.schedule.enabled) return undefined;
    near = nearby(config.times(cfg.schedule), await loadRuns(), now);
    title = printable(String(ctx.hooks.backend(cfg.storage)));
  } catch {
    return undefined;
  }
  if (!near || !(await ctx.hooks.scheduleInstalled())) return undefined;

  const prompt = ctx.prompt();
  prompt.open('backup', title);
  prompt.gap();
  if ('starts' in near) {
    const wait = near.starts.getTime() - now.getTime();
    const at = localTime(near.starts, 'time');
    prompt.line('A scheduled backup starts ' + (wait < 60e3 ? 'at ' : 'in ' + relative(wait) + ', at ') + at + '.');
  } else prompt.line('A scheduled backup finished ' + ago(near.finished.toISOString(), now.getTime()) + '.');
  await requireConfirmation(prompt.yesNo('Back up now anyway?', true));
  return prompt;
}

// Returns the error for a backup by hand that finds the backups busy, naming a scheduled backup when one is running.
async function busy(ctx: Context): Promise<Error> {
  const runs = await loadRuns();
  const now = ctx.hooks.clock();
  if (!running(ctx, runs)) return errBusy;
  return new Error(
    'a scheduled backup is already running (started ' +
      ago(runs.run!.started, now.getTime()) +
      '); please try again once it completes',
  );
}

// The scheduled run log

// Sets up a scheduled run's log. On Windows, or with `--log-file`, Frost writes the log itself and copies everything it
// prints there. Elsewhere the scheduler collects the output, so this step only trims an oversized log.
async function startLog(ctx: Context, logFile: string): Promise<LogCopy | undefined> {
  const file = logFile || path.join(config.cacheDir(), 'frost.log');
  if (!logFile && process.platform !== 'win32') {
    const st = await lstat(file).catch(() => undefined);
    if (st?.isFile() && !st.isSymbolicLink() && st.size > 1 << 20) {
      const trimmed = await openScheduledLog(file).catch(() => undefined);
      await trimmed?.close();
    }
    return undefined;
  }
  try {
    return new LogCopy(ctx, await (ctx.hooks.scheduledLog ?? openScheduledLog)(file));
  } catch (err) {
    ctx.error("couldn't open scheduled run log: " + ctx.fmt.errorText(err) + '\n');
    return undefined;
  }
}

// Copies everything a scheduled run prints into its log, without styling, by writing through `ctx.fmt` while it's open.
// Writes are chained so they land in order, and a failed write never fails the backup.
class LogCopy {
  #pending = Promise.resolve();
  #original: Format;

  constructor(
    private ctx: Context,
    private file: LogFile,
  ) {
    this.#original = ctx.fmt;
    const write = ctx.fmt.write;
    ctx.fmt = new Format(
      s => {
        this.add(strip(s));
        write(s);
      },
      ctx.fmt.colors,
      ctx.fmt.profile,
    );
  }

  add(text: string): void {
    this.#pending = this.#pending
      .then(() => this.file.write(text))
      .then(
        () => {},
        () => {},
      );
  }

  // Waits for the queued writes, closes the file, then puts the original formatter back with the block state.
  async close(): Promise<void> {
    try {
      await this.#pending;
      await this.file.close();
    } finally {
      this.#original.blockOpen = this.ctx.fmt.blockOpen;
      this.ctx.fmt = this.#original;
    }
  }
}

// Opens the scheduled run log for appending through a retained folder handle. It refuses links and anything that isn't
// a regular file, and checks the file didn't change between steps. A log over 1 MiB starts again from empty.
export async function openScheduledLog(p: string) {
  const root = await openRoot(path.dirname(p), { create: true, mode: 0o700, trustedFinalLink: true });
  const name = path.basename(p);

  let file: RootFile | undefined;
  try {
    const before = existing(root, name);
    if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1))
      throw new Error('scheduled run log must be a regular file');
    file = root.open(name, { write: true, create: true, append: true, mode: 0o600 });

    // The open handle, the name and anything there before must all be the same file.
    const current = file.stat();
    const after = root.lstat(name);
    if (
      !after.isFile() ||
      after.isSymbolicLink() ||
      current.nlink !== 1 ||
      !sameFile(current, after) ||
      (before && !sameFile(before, current))
    )
      throw new Error('scheduled run log changed while opening it');

    if (current.size > 1 << 20) {
      const trim = root.open(name, { write: true });
      try {
        const stat = trim.stat();
        if (stat.nlink !== 1 || !sameFile(stat, current))
          throw new Error('scheduled run log changed while trimming it');
        trim.truncate(0);
      } finally {
        trim.close();
      }
    }

    const held = file;
    return {
      stat: async () => held.stat(),
      write: async (data: string | Buffer) => {
        if (held.stat().nlink !== 1) throw new Error('scheduled run log must have one hardlink');
        held.writeFile(data);
        return { bytesWritten: Buffer.byteLength(data) };
      },
      close: async () => {
        try {
          held.close();
        } finally {
          root.close();
        }
      },
    };
  } catch (error) {
    try {
      file?.close();
    } finally {
      root.close();
    }
    throw error;
  }
}

// Result rows

// Summarises what changed since the last snapshot, files first, then folders.
function changesText(c: Changes): string {
  const parts: string[] = [];
  for (const key of ['added', 'changed', 'removed'] as const)
    if (c.files[key]) parts.push(humanCount(c.files[key]) + ' ' + key);
  for (const key of ['added', 'changed', 'removed'] as const)
    if (c.folders[key]) parts.push(plural(c.folders[key], 'folder') + ' ' + key);
  return parts.join(', ');
}

// Prints up to ten items, one per line, then a count of the rest.
function someOf(items: string[], total: number): string {
  const shown = Math.min(items.length, 10);
  const rest = total > shown ? '\n  ... and ' + (total - shown) + ' more' : '';
  return (
    items
      .slice(0, 10)
      .map(s => '\n  ' + printable(s))
      .join('') + rest
  );
}

// Reads how much the storage holds, when it reports that. A failure only means there's nothing to show.
export async function readUsage(backend: Backend, signal?: AbortSignal): Promise<Usage | undefined> {
  if (!backend.usage) return undefined;
  try {
    return await backend.usage(signal);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}

// Formats the storage's own warning, such as an account that's nearly full, as a sentence.
export const usageNotice = (u: Usage) => printable(sentence(u.message));

export const missingList = (paths: string[]) => paths.map(p => printable(tildify(nativePath(p)))).join(', ');

// Maps terminal apps by their `TERM_PROGRAM` value, for naming the app macOS asks about.
const terminalApps: Record<string, string> = {
  Apple_Terminal: 'Terminal',
  'iTerm.app': 'iTerm',
  vscode: 'Visual Studio Code',
  WarpTerminal: 'Warp',
  ghostty: 'Ghostty',
  WezTerm: 'WezTerm',
};

// Names what to allow when macOS refuses a backup. macOS asks a scheduled run about the bundled runtime itself, and a
// run started in a terminal about that terminal app.
export function accessHint(scheduled: boolean, runtime = process.execPath, env = process.env): string {
  const open =
    'macOS restricts access to certain folders until permission is granted. Open System Settings > Privacy & Security > Full Disk Access and ';
  if (scheduled) return open + 'add or enable ' + runtime + '.';
  const app = terminalApps[env.TERM_PROGRAM ?? ''];
  return (
    open +
    (app ? 'allow ' + app + ' (the application running Frost)' : 'allow the terminal application running Frost') +
    '. Scheduled backups also require ' +
    runtime +
    ' on this list.'
  );
}

// Formats the rows for a finished backup, including any folders that weren't found and files that couldn't be read.
export function printBackup(block: Block, res: BackupResult): void {
  const snap = res.snapshot;
  const fmt = block.fmt;

  if (res.compared && !res.unchanged && !changesNone(res.changes)) block.row('changes', changesText(res.changes));
  block.row('files', humanCount(snap.stats.files) + ' (' + humanBytes(snap.stats.bytes) + ')');

  // An unchanged backup that still uploaded something was replacing chunks storage had lost or damaged.
  const uploaded = `${humanBytes(snap.stats.new_bytes)} in ${humanCount(snap.stats.new_chunks)} chunks ${fmt.dim('(' + humanBytes(snap.stats.uploaded_bytes) + ' uploaded after compression)')}`;
  if (res.unchanged && snap.stats.new_chunks > 0 && !snap.stats.kept)
    block.row('new data', uploaded + '\n' + fmt.dim('Uploaded again because storage had lost or damaged them.'));
  else if (snap.stats.new_chunks > 0) block.row('new data', uploaded);
  else if (!res.unchanged) block.row('new data', 'none');

  if (snap.missing?.length)
    block.warnRow(
      'not found',
      fmt.caution(missingList(snap.missing)) +
        '\n' +
        fmt.dim("Skipped until they're back. If a path has moved, update it by running `frost init`."),
    );
  if (snap.stats.skipped)
    block.warnRow(
      'skipped',
      fmt.caution(`${snap.stats.skipped} items couldn't be read:`) + someOf(snap.warnings ?? [], snap.stats.skipped),
    );
  if (snap.stats.kept) {
    const versions = snap.stats.kept === 1 ? 'its previous version' : 'their previous versions';
    block.warnRow(
      'kept',
      fmt.caution(
        `${plural(snap.stats.kept, 'file')} continued changing while being read, so the snapshot saved ${versions}:`,
      ) +
        someOf(
          (snap.kept ?? []).map(p => tildify(nativePath(p))),
          snap.stats.kept,
        ),
    );
  }
}

// Lists every file a dry run would upload new data from, sorted by path, and closes the block.
export function printDryRun(block: Block, res: BackupResult, short: Map<string, string>, old = ''): void {
  const snap = res.snapshot;
  const fmt = block.fmt;

  block.gap();
  if (res.compared && !res.unchanged && !changesNone(res.changes)) block.row('changes', changesText(res.changes));
  block.row('files', humanCount(snap.stats.files) + ' (' + humanBytes(snap.stats.bytes) + ')');
  if (snap.missing?.length) block.warnRow('not found', fmt.caution(missingList(snap.missing)));
  if (old) block.row('old', old);
  block.gap();

  if (res.unchanged) {
    block.close(
      'No changes detected since snapshot ' +
        fmt.bold(shortOf(short, snap.id)) +
        ' (saved ' +
        ago(snap.time) +
        '); nothing to back up.',
    );
    return;
  }

  if (!res.planned.length) block.line('No new data to upload. All content in these files is already backed up.');
  else {
    block.line('Would upload new data from ' + plural(res.planned.length, 'file') + ':');
    block.gap();
    [...res.planned]
      .sort((a, b) => compare(a.path, b.path))
      .forEach(p => block.line(humanBytes(p.newBytes).padStart(10) + '  ' + printable(tildify(nativePath(p.path)))));
    block.gap();
    block.row(
      'total',
      fmt.bold(humanBytes(snap.stats.new_bytes)) +
        ` new, in ${humanCount(snap.stats.new_chunks)} chunks, out of ${humanBytes(snap.stats.bytes)} scanned`,
    );
  }
  block.gap();
  block.close('Nothing was uploaded. Run without the ' + fmt.bold('--dry-run') + ' flag to perform the backup.');
}
