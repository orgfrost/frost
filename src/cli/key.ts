// `frost key` shows the recovery phrase, checks a typed one or imports one. `key show` and `frost init` are the only
// commands that print the phrase.

import * as config from '../core/config.js';
import { errorMessage } from '../core/errors.js';
import { Repo, errWrongKey } from '../core/repo.js';
import { printable } from '../ui/text.js';
import { phraseKey } from './connect.js';
import { Context, errNoKey } from './context.js';
import { Format } from './format.js';
import { requireConfirmation } from './prompt.js';

// Lays the words out in four columns, numbered down each column.
export function phraseGrid(fmt: Format, phrase: string): string {
  const words = phrase.trim().split(/\s+/);
  const n = Math.ceil(words.length / 4);
  const rows: string[] = [];
  for (let r = 0; r < n; r++) {
    let row = '';
    for (let c = 0; c < 4; c++) {
      const i = c * n + r;
      if (i < words.length) row += fmt.dim(String(i + 1).padStart(2) + '.') + ' ' + words[i].padEnd(10);
    }
    rows.push(row.trimEnd());
  }
  return rows.join('\n');
}

export async function runKey(ctx: Context, action: string): Promise<void> {
  const prompt = ctx.prompt();
  const fmt = ctx.fmt;

  // The phrase shows only after the user types "show".
  if (action === 'show') {
    const key = await ctx.loadKey();
    prompt.open('recovery phrase');
    prompt.gap();
    prompt.warn(fmt.caution('Anyone with access to this recovery phrase can decrypt your backups.'));
    prompt.line('Ensure your screen is private and not being shared before proceeding.');
    await requireConfirmation(prompt.confirm('show', 'continue'));
    prompt.gap();
    prompt.line(phraseGrid(fmt, key.phrase()));
    prompt.gap();
    prompt.close(fmt.dim('key fingerprint ' + key.fingerprint()));
    return;
  }

  // Checks a typed phrase against the key on this machine and the configured storage. A missing key or config skips
  // that check.
  if (action === 'verify') {
    prompt.open('key verify');
    prompt.gap();
    const key = phraseKey(await prompt.secret(fmt.bold('Recovery phrase:')));
    prompt.ok('valid phrase  ' + fmt.dim('fingerprint ' + key.fingerprint()));

    let mismatch = false;
    try {
      const local = await ctx.loadKey();
      if (local.equals(key)) prompt.ok('matches the key on this machine');
      else {
        prompt.fail("doesn't match the key on this machine " + fmt.dim('(' + local.fingerprint() + ')'));
        mismatch = true;
      }
    } catch (err) {
      if (err !== errNoKey) throw err;
    }

    let cfg;
    try {
      cfg = await config.load();
    } catch (err) {
      if (err !== config.errNoConfig) throw err;
    }
    if (cfg) {
      const backend = ctx.hooks.backend(cfg.storage);
      try {
        await Repo.open(backend, key, ctx.signal);
        prompt.ok('opens the repository at ' + printable(String(backend)));
      } catch (err) {
        if (err === errWrongKey) {
          prompt.fail("doesn't open the repository at " + printable(String(backend)));
          throw new Error("key doesn't match");
        }
        prompt.warn("couldn't check the repository: " + fmt.errorText(err));
        throw err;
      }
    }

    prompt.gap();
    if (mismatch) throw new Error("phrase doesn't match the local key");
    prompt.close(fmt.good('The phrase checks out.'));
    return;
  }

  // Replaces the key on this machine. If there's a config, the phrase has to open its storage. Replacing a different
  // key asks first.
  if (action === 'import') {
    prompt.open('key import');
    prompt.gap();
    let local;
    try {
      local = await ctx.loadKey();
    } catch (err) {
      if (err !== errNoKey) prompt.warn(fmt.caution('The existing key file is unreadable and will be overwritten.'));
    }

    const key = phraseKey(await prompt.secret(fmt.bold('Recovery phrase:')));
    if (local?.equals(key)) {
      prompt.close(fmt.good("That's already the key on this machine."));
      return;
    }

    let cfg;
    try {
      cfg = await config.load();
    } catch (err) {
      if (err !== config.errNoConfig) throw err;
    }
    if (cfg) {
      const backend = ctx.hooks.backend(cfg.storage);
      try {
        await Repo.open(backend, key, ctx.signal);
      } catch (err) {
        // Permafrost is a service rather than a place, so the message names the backups in it.
        const what = cfg.storage.backend === 'permafrost' ? 'your backups in ' + backend : String(backend);
        throw new Error(`this phrase can't open ${what}: ${errorMessage(err)}`);
      }
      prompt.ok('opens the repository at ' + printable(String(backend)));
    } else
      prompt.line(
        fmt.dim(
          'No configuration found, so the recovery phrase could not be validated against storage. Run `frost init` next.',
        ),
      );

    if (local) {
      prompt.warn(fmt.caution('This will replace the active key on this machine (' + local.fingerprint() + ').'));
      prompt.line('Backups created with the previous key will require its original recovery phrase to restore.');
      await requireConfirmation(prompt.yesNo('Replace it?', false));
    }
    await ctx.saveKey(key);
    prompt.gap();
    prompt.close(fmt.good('Key imported. ') + fmt.dim('fingerprint ' + key.fingerprint()));
    return;
  }

  throw new Error(`unknown key action ${JSON.stringify(action)} (use show, verify or import)`);
}
