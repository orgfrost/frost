// `frost init` opens the full-screen setup from `src/tui` in a terminal. With piped input it asks plain questions one
// per line. Both save through `finishSetup`.

import { statSync } from 'node:fs';
import * as config from '../core/config.js';
import { Key } from '../core/crypto.js';
import { errorMessage } from '../core/errors.js';
import { permafrostKeyPage } from '../core/permafrost.js';
import { Repo } from '../core/repo.js';
import { authorizedLine } from '../core/sshkey.js';
import { location, type Backend } from '../core/storage.js';
import { Excluder } from '../engine/exclude.js';
import { printable } from '../ui/text.js';
import { checkAddress, checkDrivePath, joinAddress, splitAddress } from '../tui/providers.js';
import { ConnectError, RepoState } from '../tui/types.js';
import { connect, explainConnect, installKey, keyFileShown, opensRepo, phraseKey } from './connect.js';
import { Context, errNoKey } from './context.js';
import { tildify } from './format.js';
import { phraseGrid } from './key.js';
import { loadKnown, rememberChecked } from './known.js';
import { Prompter } from './prompt.js';
import { syncJob } from './sync.js';

// Saving

// Prints the closing line after a successful setup.
export const setUp = (ctx: Context) =>
  ctx.fmt.good('Frost is set up.') +
  " Preview your first backup using '" +
  ctx.fmt.bold('frost backup --dry-run') +
  "', or begin the backup with '" +
  ctx.fmt.bold('frost backup') +
  "'.";

// Saves a finished setup. It creates the repository if the storage is new, writes `config.toml` and the key file, then
// installs the scheduled job. A schedule that can't be installed shows in the returned rows instead of failing setup.
// Setup checked the storage, so the first command to use it doesn't check it again.
export async function finishSetup(
  ctx: Context,
  cfg: config.Config,
  key: Key,
  newRepo: boolean,
  signal = ctx.signal,
): Promise<[string, string][]> {
  config.validate(cfg);
  if (newRepo) {
    try {
      await Repo.init(ctx.hooks.backend(cfg.storage), key, signal);
    } catch (err) {
      throw explainConnect(err);
    }
  }
  await config.save(cfg);
  await ctx.saveKey(key);
  try {
    await rememberChecked(location(ctx.hooks.backend(cfg.storage)));
  } catch {}

  const rows: [string, string][] = [
    ['config', printable(tildify(config.configPath()))],
    ['key', printable(tildify(config.keyPath())) + ' (readable only by you)'],
  ];
  try {
    const applied = await syncJob(ctx, cfg);
    const after = applied ? '' : ', once the running backup finishes';
    rows.push([
      'schedule',
      (cfg.schedule.enabled ? cfg.schedule.every + ' via ' + (await ctx.hooks.scheduleKind()) : 'off') + after,
    ]);
  } catch (err) {
    rows.push(['schedule', 'not installed: ' + ctx.fmt.errorText(err)]);
  }
  return rows;
}

// Questions

// Filters the list to folders that don't exist yet.
function missingDirs(paths: string[]): string[] {
  return paths.filter(p => {
    try {
      return !statSync(config.expand(p)).isDirectory();
    } catch {
      return true;
    }
  });
}

// Asks until the answer passes `check`, which returns a problem to show or `''`.
async function askChecked(ctx: Context, prompt: Prompter, q: string, def: string, check: (v: string) => string) {
  for (;;) {
    const v = (await prompt.required(q, def)).trim();
    const problem = check(v);
    if (!problem) return v;
    prompt.line(ctx.fmt.dim('  ' + problem));
  }
}

// Asks where backups go and fills in that storage's settings. Without a key for the default Permafrost server, it opens
// the key page so the user can get one and paste it.
async function askStorage(ctx: Context, prompt: Prompter, cfg: config.Config): Promise<void> {
  const fmt = ctx.fmt;
  const options = [
    'Permafrost ' + fmt.dim('(one access key, nothing else to set up)'),
    'S3-compatible bucket ' + fmt.dim('(AWS, Backblaze B2, Cloudflare R2, Wasabi, Ceph, ...)'),
    'Self-hosted ' + fmt.dim('(your server over SSH)'),
    'Local drive ' + fmt.dim('(USB or internal disk)'),
  ];
  const kinds = ['permafrost', 's3', 'sftp', 'local'];
  const i = await prompt.choose(
    fmt.bold('Where would you like to store your backups?'),
    options,
    kinds.indexOf(cfg.storage.backend),
  );
  const storage = cfg.storage;

  // The answers follow kinds: 0 is Permafrost, 1 is S3, 2 is a server over SSH and 3 is a drive.
  if (i === 2) {
    storage.backend = 'sftp';
    const address = await askChecked(
      ctx,
      prompt,
      '  Server (an SSH address, like me@nas.local)',
      joinAddress(storage.sftp.host, storage.sftp.port),
      checkAddress,
    );
    Object.assign(storage.sftp, splitAddress(address));
    storage.sftp.path = (await prompt.ask('  Folder on the server', storage.sftp.path || 'frost')).trim() || 'frost';
  } else if (i === 3) {
    storage.backend = 'local';
    storage.local.path = await askChecked(
      ctx,
      prompt,
      '  Folder (a full path on a connected drive)',
      storage.local.path,
      checkDrivePath,
    );
  } else if (!i) {
    storage.backend = 'permafrost';
    if (
      !storage.permafrost.token &&
      !storage.permafrost.url &&
      (await prompt.choose('  Do you have a Permafrost access key?', ['I have a key', "I don't have a key yet"], 0)) ===
        1
    ) {
      await ctx.hooks.openBrowser(permafrostKeyPage).catch(() => {});
      prompt.line(
        '  ' +
          fmt.dim('Obtain a key at') +
          ' ' +
          fmt.bold(permafrostKeyPage.replace('https://', '')) +
          fmt.dim(', then paste it below.'),
      );
    }
    storage.permafrost.token = await prompt.secret('  Access key', storage.permafrost.token);
  } else {
    storage.backend = 's3';
    storage.s3.endpoint = await prompt.required('  Endpoint (e.g. s3.us-east-1.amazonaws.com)', storage.s3.endpoint);
    storage.s3.region = await prompt.ask(
      "  Region (blank if your server or provider doesn't use one)",
      storage.s3.region,
    );
    storage.s3.bucket = await prompt.required('  Bucket', storage.s3.bucket);
    storage.s3.prefix = (
      await prompt.ask('  Folder inside the bucket (/ for the top level)', storage.s3.prefix)
    ).replace(/^\/+|\/+$/g, '');
    storage.s3.access_key_id = await prompt.required('  Access key ID', storage.s3.access_key_id);
    storage.s3.secret_access_key = await prompt.secret('  Secret access key', storage.s3.secret_access_key);
  }
}

// Frost's SSH key isn't on the server yet. `ssh` can add it after asking for the password, or the person adds the line
// by hand. Returns the connection options for the next try. A key added by hand may come with a server this computer
// hasn't seen, so its host key is trusted the first time.
async function addKey(ctx: Context, prompt: Prompter, storage: config.Storage): Promise<{ acceptNewHostKey: boolean }> {
  const fmt = ctx.fmt;
  const way = await prompt.choose(
    "Frost's SSH key isn't on " + printable(storage.sftp.host) + ' yet.',
    ['Add it for me ' + fmt.dim('(needs your password once)'), "I'll add it myself"],
    0,
  );
  if (!way) {
    try {
      await installKey(ctx, storage);
    } catch (err) {
      prompt.fail(fmt.caution("the key wasn't added: " + fmt.errorText(err)));
    }
    return { acceptNewHostKey: false };
  }
  prompt.line('  Add the following line to ~/.ssh/authorized_keys on ' + printable(storage.sftp.host) + ':');
  prompt.line('  ' + fmt.bold(printable(authorizedLine(await ctx.hooks.sshKey()))));
  prompt.line(fmt.dim("  It's also in " + printable(keyFileShown()) + '.'));
  await prompt.ask(fmt.dim('Press Enter once added.'));
  return { acceptNewHostKey: true };
}

// Allows three tries at the recovery phrase for backups that are already in the storage.
async function askPhraseFor(ctx: Context, prompt: Prompter, backend: Backend): Promise<Key> {
  for (let tries = 0; tries < 3; tries++) {
    const phrase = await prompt.secret(ctx.fmt.bold('Recovery phrase:'));
    try {
      const key = phraseKey(phrase);
      await opensRepo(ctx, backend, key);
      return key;
    } catch (err) {
      prompt.fail(ctx.fmt.errorText(err));
    }
  }
  throw new Error("couldn't unlock the repository");
}

// Shows a new recovery phrase, then asks for two of its words to check it was written down.
async function showNewPhrase(ctx: Context, prompt: Prompter, key: Key): Promise<void> {
  const fmt = ctx.fmt;
  prompt.gap();
  prompt.section('your recovery phrase');
  prompt.gap();
  prompt.line(phraseGrid(fmt, key.phrase()));
  prompt.gap();
  prompt.line(fmt.bold('Write down these 24 words and store them in a secure location.'));
  prompt.line('This phrase is required to restore your files if this machine is lost or replaced.');
  prompt.line('Your storage provider and the developers cannot recover these words for you.');
  prompt.gap();

  const words = key.phrase().split(' ');
  for (;;) {
    await prompt.ask(fmt.dim('Press Enter once you have saved them securely.'));
    const [i, j] = ctx.hooks.pickWords();
    const a = await prompt.ask(`Verification step: enter word #${i + 1}:`);
    const b = await prompt.ask(`Enter word #${j + 1}:`);
    if (a.toLowerCase() === words[i] && b.toLowerCase() === words[j]) {
      prompt.ok('Correct.');
      return;
    }
    prompt.warn(fmt.caution("That doesn't match."));
    if (await prompt.yesNo('See the words again?', true)) {
      prompt.gap();
      prompt.line(phraseGrid(fmt, key.phrase()));
      prompt.gap();
    }
  }
}

// Choosing a key

// Picks the key for the storage that was found. That's the key on this machine if it opens the backups, the phrase for
// backups made with another key or a new key for empty storage.
async function promptKey(
  ctx: Context,
  prompt: Prompter,
  backend: Backend,
  state: RepoState,
  local?: Key,
): Promise<{ key: Key; newRepo: boolean }> {
  if (state === RepoState.LocalOK) {
    prompt.gap();
    prompt.ok('Your key on this machine opens this storage.');
    return { key: local!, newRepo: false };
  }

  if (state === RepoState.NeedsPhrase || state === RepoState.LocalWrong) {
    prompt.gap();
    if (state === RepoState.NeedsPhrase)
      prompt.line('Existing Frost backups detected in this storage location. Enter the recovery phrase to connect.');
    else {
      prompt.line('This storage location contains backups created with a different key from the one on this machine.');
      prompt.line('Enter the recovery phrase for these backups to configure Frost to use that key locally.');
    }
    return { key: await askPhraseFor(ctx, prompt, backend), newRepo: false };
  }

  // Empty storage keeps the key on this machine. If this machine's backups are somewhere else, ask before starting a
  // separate set.
  if (local) {
    const known = await loadKnown();
    if (known.where && known.where !== location(backend)) {
      prompt.gap();
      prompt.warn(
        `No backups found in ${printable(String(backend))}. This machine's active backups are located in ${printable(known.shown ?? '')}.`,
      );
      prompt.line(
        'Existing backups will remain untouched, but Frost will now only manage snapshots from this location. The initial backup will upload the selected data again.',
      );
      if (!(await prompt.yesNo('Initialize a separate set of backups at this location?', false)))
        throw new Error(
          'nothing was changed. To continue using existing backups, run `frost init` and point to ' + known.shown,
        );
    }
    return { key: local, newRepo: true };
  }

  const key = ctx.hooks.newKey();
  await showNewPhrase(ctx, prompt, key);
  return { key, newRepo: true };
}

// Plain setup

export async function runInit(ctx: Context): Promise<void> {
  const cfg = await config.loadFile().catch(e => {
    if (e !== config.errNoConfig) throw e;
    return config.defaultConfig();
  });
  const existing = !!cfg.paths.length;
  let local: Key | undefined;
  try {
    local = await ctx.loadKey();
  } catch (err) {
    if (err !== errNoKey) throw err;
  }

  // A real terminal gets the full-screen setup.
  if (ctx.inputTTY && ctx.outputTTY && ctx.ansiOK) {
    if (ctx.hooks.setup) return ctx.hooks.setup(ctx, cfg, existing, local);
    const { runSetup } = await import('./tui.js');
    return runSetup(ctx, cfg, existing, local);
  }

  const prompt = ctx.prompt();
  const fmt = ctx.fmt;
  prompt.open('Frost setup');
  if (existing) prompt.line(fmt.dim('Existing config found. Press Enter to retain the current value.'));
  prompt.gap();

  // Ask for storage until it connects. A self-hosted server that won't take Frost's key yet gets the key added and is
  // tried again without asking for its settings.
  let connected: { backend: Backend; state: RepoState } | undefined;
  let options: { acceptNewHostKey?: boolean } | undefined;
  while (!connected) {
    if (!options) await askStorage(ctx, prompt, cfg);
    prompt.question(fmt.dim('Connecting ...'));
    try {
      connected = await connect(ctx, cfg.storage, local, ctx.signal, options);
      fmt.write(fmt.good('ok') + '\n');
    } catch (err) {
      fmt.write(fmt.error('failed') + '\n');
      if (err instanceof ConnectError && err.about === 'login' && cfg.storage.backend === 'sftp' && !options) {
        options = await addKey(ctx, prompt, cfg.storage);
        continue;
      }
      options = undefined;
      prompt.fail(fmt.caution(fmt.errorText(err)));
      prompt.gap();
    }
  }
  prompt.gap();

  // Ask for the folders. Each one is checked against those before it. A duplicate or a folder inside another is a
  // problem, and a folder that contains earlier ones replaces them.
  for (;;) {
    const list = await prompt.list(
      fmt.bold('Folders to back up') + fmt.dim(' (full paths, comma separated)'),
      cfg.paths,
    );
    let paths: string[] = [];
    let problem = '';
    for (const v of list) {
      try {
        const added = await config.addPath(v, paths);
        paths = [...paths.filter((_p, i) => !added.inside.includes(i)), added.path];
      } catch (err) {
        problem = v + ': ' + errorMessage(err);
        break;
      }
    }
    if (problem) {
      prompt.warn(fmt.caution(printable(problem)));
      continue;
    }
    if (!paths.length) {
      prompt.line(fmt.dim('  add at least one folder'));
      continue;
    }
    cfg.paths = paths;
    const missing = missingDirs(paths);
    if (!missing.length) break;
    prompt.warn(fmt.caution('not found: ' + missing.map(printable).join(', ')));
    if (await prompt.yesNo('  Add anyway? Missing paths will be skipped until they become available.', false)) break;
  }

  // Ask for exclude patterns until they all compile.
  for (;;) {
    cfg.exclude = await prompt.list(
      fmt.bold('Skip files matching') + fmt.dim(' (comma separated, - for none)'),
      cfg.exclude,
    );
    const bad = cfg.exclude.find(pat => {
      try {
        new Excluder([pat]);
        return false;
      } catch {
        return true;
      }
    });
    if (!bad) break;
    prompt.warn(fmt.caution(JSON.stringify(bad) + ' is not a valid pattern; check matching brackets'));
  }
  prompt.gap();

  // Ask about the schedule. Automatic backups default to on for a first setup.
  cfg.schedule.enabled = await prompt.yesNo(fmt.bold('Back up automatically?'), cfg.schedule.enabled || !existing);
  if (cfg.schedule.enabled)
    for (;;) {
      cfg.schedule.every = await prompt.ask(
        fmt.bold('How often?') + fmt.dim(' (' + config.intervals.join(', ') + ')'),
        cfg.schedule.every || 'daily',
      );
      try {
        config.interval(cfg.schedule.every);
        break;
      } catch {
        prompt.line(fmt.dim('  pick one of: ' + config.intervals.join(', ')));
      }
    }

  config.validate(cfg);
  const { key, newRepo } = await promptKey(ctx, prompt, connected.backend, connected.state, local);
  const rows = await finishSetup(ctx, cfg, key, newRepo);
  prompt.gap();
  rows.forEach(([label, value]) => prompt.row(label, value));
  prompt.gap();
  prompt.close(setUp(ctx));
}
