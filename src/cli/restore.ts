// `frost restore` restores a snapshot beside the originals, into another folder or over the originals. Without a
// snapshot, it opens the snapshot browser.

import { stat } from 'node:fs/promises';
import path from 'node:path';
import * as config from '../core/config.js';
import { errorMessage } from '../core/errors.js';
import { computers, resolve, restoreBase, sameHost, shorten, shortOf } from '../core/snapshot.js';
import { ago, localTime } from '../core/time.js';
import { slash } from '../engine/exclude.js';
import {
  besideFolder,
  canOverwrite,
  Engine,
  newRestoreFolder,
  RestoreError,
  skippedHint,
  unreadableText,
} from '../engine/index.js';
import { humanBytes, printable } from '../ui/text.js';
import { frostCommand } from './command.js';
import { Context } from './context.js';
import { humanCount, nativePath, plural, statusLine, tildify } from './format.js';
import { requireConfirmation } from './prompt.js';

interface RestoreFlags {
  beside: boolean;
  to: string;
  overwrite: boolean;
  yes: boolean;
  computer?: string;
  configDir?: string;
  cacheDir?: string;
}

// Generates the command that carries on an interrupted restore. Ordinary Windows paths work in `cmd` and `PowerShell`.
// Paths containing shell expansion characters use PowerShell literals and the runtime directly, avoiding `frost.cmd`'s
// extra round of argument expansion.
export function rerunCommand(
  id: string,
  paths: string[],
  flags: RestoreFlags,
  platform: NodeJS.Platform = process.platform,
): string {
  const args = [
    'restore',
    id,
    ...paths.map(p => (platform === 'win32' ? p.replaceAll('/', '\\') : p)),
    ...(flags.beside ? ['--beside'] : flags.to ? ['--to', flags.to] : flags.overwrite ? ['--overwrite'] : []),
    ...(flags.configDir ? ['--config-dir', flags.configDir] : []),
    ...(flags.cacheDir ? ['--cache-dir', flags.cacheDir] : []),
  ];
  return frostCommand(args, platform);
}

export async function runRestore(ctx: Context, args: string[], flags: RestoreFlags): Promise<void> {
  if (!args.length) {
    if (flags.computer) throw new Error('say which snapshot too, e.g., `frost restore latest --computer <name>`');
    if (!ctx.inputTTY) throw new Error('specify the target snapshot to restore, e.g., `frost restore latest`');
    if (ctx.hooks.browser) return ctx.hooks.browser(ctx);
    const { runBrowser } = await import('./tui.js');
    return runBrowser(ctx);
  }

  // Exactly one destination flag must be given.
  const n = Number(flags.beside) + Number(flags.overwrite) + Number(!!flags.to);
  if (!n) throw new Error('specify a restore destination using --beside, --to <dir>, or --overwrite');
  if (n > 1) throw new Error('choose only one of --beside, --to and --overwrite');
  if (flags.to) {
    flags.to = path.resolve(config.expand(flags.to));
    if (!(await stat(flags.to).catch(() => undefined))?.isDirectory())
      throw new Error("there's no folder at " + tildify(flags.to));
  }

  // A restore needs only the repository, so a backup can run beside it.
  const { repo } = await ctx.openRepo();
  // Paths are made slash-separated to match the snapshot's. Without any, a new folder is laid out from the snapshot's
  // own folders, and `--overwrite` restores everything in place.
  const unreadable: string[] = [];
  const { snapshots: cached, own } = await ctx.cached(repo);
  const snaps = await repo.snapshots(cached, ctx.signal, id => unreadable.push(id));
  const wanted = args[0].trim().toLowerCase();
  if (unreadable.length && (!snaps.length || (wanted && unreadable.some(id => id.startsWith(wanted)))))
    throw new Error(
      unreadableText(unreadable) +
        (snaps.length ? '. Choose another snapshot from `frost status --all`' : '. No other snapshots are left'),
    );
  const snap = resolve(snaps, args[0], new Date(), { own, computer: flags.computer });
  const foreign = !own.some(name => sameHost(name, snap.host));
  const rerunInclude = args.slice(1).map(p => slash(path.resolve(config.expand(p))));
  const rerun = rerunCommand(snap.id, rerunInclude, {
    ...flags,
    ...(process.env.FROST_CONFIG_DIR ? { configDir: path.resolve(config.dir()) } : {}),
    ...(process.env.FROST_CACHE_DIR ? { cacheDir: path.resolve(config.cacheDir()) } : {}),
  });
  const include = rerunInclude.length || flags.overwrite ? rerunInclude : snap.paths;

  // Checks the destination before showing anything. A new folder may pick up an unfinished restore of the same
  // snapshot and paths.
  let base = restoreBase(include);
  let target = '';
  let resume = false;
  if (flags.beside) {
    try {
      ({ dir: target, resume } = await besideFolder(base, snap.id, include));
    } catch (err) {
      throw new Error('cannot restore alongside original files: ' + errorMessage(err) + '. Use --to <dir> instead');
    }
  } else if (flags.to) ({ dir: target, resume } = await newRestoreFolder(flags.to, snap.id, include));
  else {
    try {
      await canOverwrite(include.length ? include : snap.paths);
    } catch (err) {
      throw new Error('cannot overwrite original files: ' + errorMessage(err) + '. Use --beside or --to <dir> instead');
    }
  }

  const prompt = ctx.prompt();
  prompt.open('restore ' + shortOf(shorten(snaps), snap.id), localTime(snap.time) + ' (' + ago(snap.time) + ')');
  prompt.gap();
  if (unreadable.length) prompt.warnRow('left out', ctx.fmt.caution(unreadableText(unreadable)));
  // Names the computer whenever the snapshot could have come from more than one.
  if (foreign && flags.overwrite)
    prompt.warnRow('computer', printable(snap.host) + ' ' + ctx.fmt.caution('(not this computer)'));
  else if (foreign || computers(snaps).length > 1) prompt.row('computer', printable(snap.host));
  prompt.row('paths', include.length ? include.map(printable).join('\n') : 'everything');
  if (target)
    prompt.row(
      'into',
      printable(tildify(target)) + (resume ? ctx.fmt.dim(', carrying on with the unfinished restore there') : ''),
    );
  else {
    // Restoring in place has no base, so every file goes back to its original path.
    base = '';
    prompt.warnRow('into', 'original locations ' + ctx.fmt.caution('(existing files will be replaced)'));
  }
  if (flags.overwrite && !flags.yes) {
    prompt.gap();
    await requireConfirmation(prompt.yesNo('Go ahead?', false));
  }

  // Progress redraws at most every 100 ms. The checking phase compares what's already on disk.
  let last = 0;
  try {
    const res = await new Engine(repo).restore(
      snap.id,
      {
        target,
        newTarget: !!target,
        base,
        include,
        progress:
          ctx.outputTTY && ctx.ansiOK
            ? pr => {
                if (Date.now() - last < 100) return;
                last = Date.now();
                const name = ctx.fmt.dim(printable(path.posix.basename(pr.path)));
                statusLine(
                  ctx.fmt.write,
                  ctx.fmt.railed(
                    pr.checking
                      ? `checking what's already there, ${humanBytes(pr.bytes)} of ${humanBytes(pr.totalBytes)}  ${name}`
                      : `${humanCount(pr.files)}/${humanCount(pr.totalFiles)} files, ${humanBytes(pr.bytes)} of ${humanBytes(pr.totalBytes)}  ${name}`,
                  ),
                  ctx.width,
                );
              }
            : undefined,
      },
      ctx.signal,
    );
    if (ctx.outputTTY && ctx.ansiOK) ctx.fmt.write('\r\x1b[K');
    prompt.gap();
    if (res.skipped.length) {
      prompt.warnRow(
        'skipped',
        ctx.fmt.caution(plural(res.skipped.length, 'item') + " couldn't be restored:") +
          res.skipped
            .map(s => `\n  ${printable(nativePath(s.path))}\n    ${ctx.fmt.dim(printable(s.reason))}`)
            .join('') +
          '\n' +
          ctx.fmt.dim(skippedHint),
      );
      prompt.gap();
      throw new Error(
        `restored ${plural(res.files, 'file')} (${humanBytes(res.bytes)}), but left out ${plural(res.skipped.length, 'item')}`,
      );
    }
    prompt.close(
      ctx.fmt.good('Restored') +
        ` ${humanCount(res.files)} files (${humanBytes(res.bytes)}), every chunk checked against its hash.`,
    );
  } catch (err) {
    // An unfinished restore keeps what's done, and the error says how to carry on.
    if (ctx.outputTTY && ctx.ansiOK) ctx.fmt.write('\r\x1b[K');
    if (err instanceof RestoreError && err.result.unfinished)
      throw new Error(
        err.message +
          '\n\nCompleted files and unfinished restore data have been preserved. To resume, run' +
          (rerun.startsWith('& ') ? ' the following in PowerShell' : '') +
          ':\n\n  ' +
          rerun,
      );
    throw err;
  }
}
