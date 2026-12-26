// `frost delete` deletes snapshots and the data only they use, after showing what goes and asking. It also deletes old
// snapshots after a backup, by the `keep` settings.

import type { KeepRule } from '../engine/index.js';
import { deletable, expired, keepsAll, type DeleteProgress, type Engine } from '../engine/index.js';
import { errorMessage } from '../core/errors.js';
import { LockConflict } from '../core/locks.js';
import { computers, newestFirst, sameHost, shorten, shortOf, type Snapshot } from '../core/snapshot.js';
import { localTime } from '../core/time.js';
import { humanBytes, printable, width as cells } from '../ui/text.js';
import type { Context } from './context.js';
import { humanCount, plural, statusLine, type Block } from './format.js';
import { requireConfirmation } from './prompt.js';

interface DeleteFlags {
  dryRun: boolean;
  yes: boolean;
}

// Finds the snapshot an ID or the start of one names. Times and `latest` aren't accepted, because they'd pick a
// different snapshot from one day to the next.
function find(ids: string[], wanted: string): string {
  const value = wanted.trim().toLowerCase();
  const matches = value ? ids.filter(id => id.startsWith(value)) : [];
  if (ids.includes(value)) return value;
  if (matches.length === 1) return matches[0];
  if (matches.length)
    throw new Error(
      `${JSON.stringify(wanted)} matches ${matches.length} snapshots; provide additional ID characters. Nothing was deleted`,
    );
  if (/^(latest|today|yesterday)$|^\d/.test(value))
    throw new Error(
      `${JSON.stringify(wanted)} isn't an ID. Deleting takes snapshot IDs only, which \`frost status --all\` lists. Nothing was deleted`,
    );
  throw new Error(
    `no snapshot has the ID ${JSON.stringify(wanted)}. \`frost status --all\` lists every ID. Nothing was deleted`,
  );
}

// "about 1.2 GB", or that there's nothing to free.
export const freedText = (bytes: number): string => (bytes ? 'about ' + humanBytes(bytes) : 'almost nothing');

function progressLine(ctx: Context): ((p: DeleteProgress) => void) | undefined {
  if (!ctx.outputTTY || !ctx.ansiOK) return undefined;
  let last = 0;
  return p => {
    if (Date.now() - last < 100) return;
    last = Date.now();
    const text = p.phase === 'reading' ? 'Checking what other snapshots need' : 'Deleting';
    const share = p.total ? ` ${Math.floor((100 * p.done) / p.total)}%` : '';
    statusLine(ctx.fmt.write, ctx.fmt.railed(ctx.fmt.dim(text + '...' + share)), ctx.width);
  };
}

const clearLine = (ctx: Context) => {
  if (ctx.outputTTY && ctx.ansiOK) ctx.fmt.write('\r\x1b[K');
};

export async function runDelete(ctx: Context, args: string[], flags: DeleteFlags): Promise<void> {
  if (!args.length)
    throw new Error('say which snapshots to delete, e.g., `frost delete maple-absurd-3f1c`. `frost status` lists them');
  if (!flags.yes && !flags.dryRun && !ctx.inputTTY)
    throw new Error("add --yes to delete without a terminal to ask in, or --dry-run to see what's deleted");

  const app = await ctx.openApp();
  try {
    const { engine } = app;
    const { snaps } = await engine.refreshSnapshots(ctx.signal);
    const { saved, orphans } = await deletable(engine.repo, ctx.signal);
    const all = [...saved, ...orphans];
    const ids = [...new Set(args.map(arg => find(all, arg)))];
    const known = new Map(snaps.map(s => [s.id, s]));
    const chosen = ids.map(id => known.get(id)).filter((s): s is Snapshot => !!s);
    chosen.sort(newestFirst);
    const short = shorten(all.map(id => ({ id })));

    const prompt = ctx.prompt();
    prompt.open(flags.dryRun ? 'delete, dry run' : 'delete', printable(String(engine.repo.backend)));
    prompt.gap();
    const own = engine.ownHosts(ctx.hooks.hostname());
    const mine = (s: Snapshot) => own.some(name => sameHost(name, s.host));
    const wide = Math.max(...ids.map(id => shortOf(short, id).length));
    const size = Math.max(...chosen.map(s => cells(humanBytes(s.stats.bytes))), 0);
    for (const s of chosen)
      prompt.line(
        [
          ctx.fmt.bold(shortOf(short, s.id)) + ' '.repeat(wide - shortOf(short, s.id).length),
          localTime(s.time),
          humanBytes(s.stats.bytes).padStart(size),
          ...(computers(snaps).length > 1
            ? [printable(s.host) + (mine(s) ? '' : ctx.fmt.caution(' (not this computer)'))]
            : []),
        ].join('  '),
      );
    for (const id of ids.filter(id => !known.has(id)))
      prompt.line(
        ctx.fmt.bold(shortOf(short, id)) +
          ' '.repeat(wide - shortOf(short, id).length) +
          ctx.fmt.dim(saved.includes(id) ? '  damaged' : '  only partly there'),
      );
    prompt.gap();

    const progress = progressLine(ctx);
    let plan;
    try {
      plan = await engine.planDeletion(ids, ctx.signal, progress);
    } finally {
      clearLine(ctx);
    }
    prompt.row('frees', freedText(plan.bytes) + ctx.fmt.dim(', the data no other snapshot uses'));
    const resumed = plan.targets.length - ids.length;
    if (resumed) prompt.row('also', `finishes deleting ${plural(resumed, 'snapshot')} from before`);
    if (plan.unreadable)
      prompt.warnRow(
        'damaged',
        ctx.fmt.caution(`${plural(plan.unreadable, 'file list')} can't be read, so some data stays in storage`),
      );

    // Losing the newest snapshot, or the only one, deserves a second look.
    const rest = snaps.filter(s => !ids.includes(s.id));
    const newest = snaps.filter(mine).sort(newestFirst)[0];
    if (snaps.length && !rest.length) prompt.warnRow('nothing left', ctx.fmt.caution('This deletes every snapshot.'));
    else if (newest && ids.includes(newest.id))
      prompt.warnRow('newest', ctx.fmt.caution("This includes this computer's newest snapshot."));
    if (engine.repo.info.version < 3 && computers(snaps).length > 1)
      prompt.warnRow(
        'computers',
        ctx.fmt.caution('Every computer that shares this storage needs this version of Frost or newer.') +
          '\n' +
          ctx.fmt.dim("Older versions can't open the storage after this. Update them first with `frost update`."),
      );
    prompt.gap();

    if (flags.dryRun) {
      prompt.close('Nothing was deleted. Run without the ' + ctx.fmt.bold('--dry-run') + ' flag to delete.');
      return;
    }
    const what = plural(ids.length, 'snapshot');
    if (!flags.yes) {
      await requireConfirmation(prompt.yesNo(`Delete ${what}? This can't be undone.`, false));
      prompt.gap();
    }
    try {
      await plan.run(ctx.hooks.hostname(), ctx.signal, progress);
    } finally {
      clearLine(ctx);
    }
    prompt.close(ctx.fmt.good('Deleted') + ` ${what} and freed ${freedText(plan.bytes)}.`);
  } finally {
    await app.close();
  }
}

// Old snapshots

// Says what the `keep` settings keep, like "7 daily, 4 weekly".
export const keepText = (rule: KeepRule): string =>
  (['daily', 'weekly', 'monthly'] as const)
    .filter(key => rule[key])
    .map(key => `${humanCount(rule[key])} ${key}`)
    .join(', ');

// Lists this computer's snapshots that the `keep` settings no longer keep.
export const expiredSnapshots = (ctx: Context, engine: Engine, rule: KeepRule): Snapshot[] =>
  expired([...engine.manifest!.snapshots().values()], engine.ownHosts(ctx.hooks.hostname()), rule, ctx.hooks.clock());

// A scheduled run that finds another computer backing up tries again this often. Computers often share a schedule, and
// one that gave up at once might never get a turn.
const conflictWaits = Array<number>(10).fill(60e3);

// Deletes them after a backup and prints a row. The backup has done its job, so a problem here only warns, and the next
// backup tries again.
export async function deleteExpired(
  ctx: Context,
  block: Block,
  engine: Engine,
  rule: KeepRule,
  scheduled = false,
): Promise<void> {
  if (keepsAll(rule)) return;
  try {
    const old = expiredSnapshots(ctx, engine, rule);
    if (!old.length) return;
    const have = new Set(await engine.repo.snapshotIDs(ctx.signal));
    const ids = old.map(s => s.id).filter(id => have.has(id));
    if (!ids.length) return;
    const plan = await engine.planDeletion(ids, ctx.signal);
    for (const wait of scheduled ? conflictWaits : [])
      try {
        await plan.run(ctx.hooks.hostname(), ctx.signal);
        break;
      } catch (err) {
        if (!(err instanceof LockConflict)) throw err;
        await ctx.hooks.wait(wait, ctx.signal);
      }
    if (!plan.finished) await plan.run(ctx.hooks.hostname(), ctx.signal);
    block.row(
      'old',
      `${plural(ids.length, 'snapshot')} deleted, ${freedText(plan.bytes)} freed ` +
        block.fmt.dim(`(keeping ${keepText(rule)})`),
    );
  } catch (err) {
    ctx.signal?.throwIfAborted();
    if (err instanceof LockConflict)
      block.row('old', block.fmt.dim('not deleted yet, another computer is using the storage'));
    else block.warnRow('old', block.fmt.caution("old snapshots couldn't be deleted: ") + block.fmt.errorText(err));
  }
}
