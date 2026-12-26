// Connects the full-screen browser and setup in src/tui to the CLI's repository, config and storage helpers. Commands
// import it only when they need a TUI.

import { statSync } from 'node:fs';
import * as config from '../core/config.js';
import { Key } from '../core/crypto.js';
import { computers } from '../core/snapshot.js';
import { location } from '../core/storage.js';
import { Engine } from '../engine/index.js';
import { loadState } from '../platform/update.js';
import { runBrowser as browser, DeleteStopped, RestoreStopped } from '../tui/browser.js';
import { setup } from '../tui/setup.js';
import { connect, installKey, keyFileShown, unlock } from './connect.js';
import { Context } from './context.js';
import { finishSetup, setUp } from './init.js';
import { loadKnown } from './known.js';
import { updateStatePath, updateSummary } from './update.js';

// Reads what the browser needs from the manifest, then closes the manifest before the browser opens. Restores run on a
// repository-only engine, so the manifest lock isn't held while browsing.
export async function runBrowser(ctx: Context): Promise<void> {
  const app = await ctx.openApp();
  const manifest = app.engine.manifest!;
  const repo = app.engine.repo;
  const state = {
    known: manifest.snapshots(),
    own: app.engine.ownHosts(ctx.hooks.hostname()),
    last: app.engine.lastBackup(),
    hasLast: !!app.engine.lastBackup(),
    verify: app.engine.lastVerify(),
    hasVerify: !!app.engine.lastVerify(),
    version: ctx.version,
    updates: updateSummary(app.cfg, await loadState(updateStatePath()), ctx.version)[0].replaceAll('`', ''),
  };
  await app.close();

  const engine = new Engine(repo);
  try {
    await browser(
      {
        label: String(repo.backend),
        fingerprint: repo.key.fingerprint(),
        snapshots: (known, signal, unreadable) =>
          repo.snapshots(known as Parameters<typeof repo.snapshots>[0], signal, unreadable),
        loadTree: (id, signal) => repo.loadTree(id, signal),
        restore: (id, opts, signal) => engine.restore(id, opts, signal),

        // Deleting needs the manifest, so each step opens it again and lets go of it straight after. The question can
        // stay on screen for hours, and a scheduled backup mustn't wait for the answer.
        planDelete: async (id, signal) => {
          const withApp = async <T>(work: (engine: Engine) => Promise<T>): Promise<T> => {
            const app = await ctx.openApp();
            try {
              return await work(app.engine);
            } finally {
              await app.close();
            }
          };
          return withApp(async engine => {
            const plan = await engine.planDeletion([id], signal);
            const snaps = await engine.repo.snapshots(engine.manifest!.snapshots(), signal, () => {});
            return {
              bytes: plan.bytes,
              damaged: plan.unreadable > 0,
              locksOut: engine.repo.info.version < 3 && computers(snaps).length > 1,
              run: (progress, signal) =>
                withApp(async engine =>
                  (await engine.planDeletion([id], signal)).run(ctx.hooks.hostname(), signal, p => {
                    if (p.phase === 'deleting') progress(p.done, p.total);
                  }),
                ),
            };
          });
        },
      },
      app.cfg,
      state,
      { signal: ctx.signal, colorProfile: ctx.fmt.profile },
      { openBrowser: ctx.hooks.openBrowser },
    );
  } catch (err) {
    if (err instanceof DeleteStopped) {
      ctx.fmt.single(
        ctx.fmt.caution('Deletion stopped.') + ' To finish it, run ' + ctx.fmt.bold('frost delete ' + err.id) + '.',
      );
      return;
    }
    // A restore stopped by the user prints as a one-line result rather than an error.
    if (err instanceof RestoreStopped) {
      ctx.fmt.single(ctx.fmt.caution('Restore stopped.') + ' ' + err.message.replace(/^Restore stopped\. /, ''));
      return;
    }
    throw err;
  }
}

// Runs the full-screen setup with the same connect, unlock and save steps as plain `frost init`.
export async function runSetup(ctx: Context, cfg: config.Config, existing: boolean, local?: Key): Promise<void> {
  const known = await loadKnown();
  const result = await setup(
    {
      localKey: local,
      connect: async (s, signal, options) => (await connect(ctx, s, local, signal, options)).state,
      newKey: ctx.hooks.newKey,
      unlock: (s, phrase, signal) => unlock(ctx, s, phrase, signal),
      finish: (cfg, key, newRepo, signal) => finishSetup(ctx, cfg, key as Key, newRepo, signal),
      pickWords: ctx.hooks.pickWords,
      dirExists: p => {
        try {
          return statSync(config.expand(p)).isDirectory();
        } catch {
          return false;
        }
      },

      // Returns where this machine's backups were last opened if the chosen storage is somewhere else.
      elsewhere: s => {
        try {
          return known.where && known.where !== location(ctx.hooks.backend(s)) ? (known.shown ?? '') : '';
        } catch {
          return '';
        }
      },
      openBrowser: url => void ctx.hooks.openBrowser(url).catch(() => {}),
      addKey: s => installKey(ctx, s),
      keyFile: keyFileShown,
      reveal: file => void ctx.hooks.reveal(config.expand(file)).catch(() => {}),
    },
    cfg,
    existing,
    { signal: ctx.signal, colorProfile: ctx.fmt.profile },
  );

  if (!result.saved) {
    ctx.fmt.single(ctx.fmt.dim('Setup closed. Nothing was changed.'));
    return;
  }
  const block = ctx.fmt.block();
  block.open('Frost setup');
  block.gap();
  result.rows.forEach(([label, value]) => block.row(label, value));
  block.gap();
  block.close(setUp(ctx));
}
