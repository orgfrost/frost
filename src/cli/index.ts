// Parses and dispatches command-line input. `execute` runs one command and turns errors into the exit code and error
// line that `main.ts` and the tests see.

import * as config from '../core/config.js';
import { APIError } from '../core/permafrost.js';
import { runBackup } from './backup.js';
import { runConfig } from './config.js';
import { runDelete } from './delete.js';
import { cantReachPermafrost, permafrostLookupFailed } from './connect.js';
import { Context, type ContextOptions } from './context.js';
import { commands, rootHelp } from './help.js';
import { runInit } from './init.js';
import { runKey } from './key.js';
import { runRestore } from './restore.js';
import { runStatus } from './status.js';
import { applyConfigEdits, syncAfterBackup } from './sync.js';
import { runUpdate } from './update.js';

export { Context, type ContextOptions };

// Parsing

interface Parsed {
  command: string;
  args: string[];
  flags: Map<string, string[]>;
}

// Lists the flags each command accepts. A bool flag takes no value, a value flag takes one and an array flag can
// repeat.
const defs: Record<string, Record<string, 'bool' | 'value' | 'array'>> = {
  '': {},
  init: {},
  backup: {
    'dry-run': 'bool',
    path: 'array',
    exclude: 'array',
    'no-verify': 'bool',
    scheduled: 'bool',
    'log-file': 'value',
  },
  restore: { beside: 'bool', to: 'value', overwrite: 'bool', yes: 'bool', computer: 'value' },
  status: { verify: 'bool', all: 'bool', json: 'bool' },
  browse: {},
  delete: { 'dry-run': 'bool', yes: 'bool' },
  config: { 'show-secrets': 'bool', 'after-backup': 'bool' },
  key: {},
  update: { check: 'bool' },
};

// Lists the flags every command accepts.
const global: Partial<Record<string, 'bool' | 'value' | 'array'>> = {
  help: 'bool',
  version: 'bool',
  'config-dir': 'value',
  'cache-dir': 'value',
};

const aliases: Record<string, string> = { h: 'help', v: 'version', n: 'dry-run', y: 'yes', a: 'all' };

// Parses `argv` with the rules and error wording of the cobra and pflag libraries, which the CLI fixtures record.
export function parse(argv: string[]): Parsed {
  const names = new Set(commands.map(c => c[0].split(' ')[0]));
  let command = '';
  let args: string[] = [];
  let passthrough = false;
  const flags = new Map<string, string[]>();

  // The first pass finds the command word, so an unknown command is reported before any flag error. A flag that isn't a
  // global bool takes the next word as its value.
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (token.startsWith('-') && token !== '-') {
      const name = token.startsWith('--') ? token.slice(2).split('=')[0] : aliases[token[1]];
      const type = global[name];
      if (type !== 'bool' && !token.includes('=')) i++;
      continue;
    }
    if (!names.has(token)) throw new Error(`unknown command ${JSON.stringify(token)} for "frost"`);
    break;
  }

  // The second pass reads the flags and arguments. Everything after `--` is an argument.
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--' && !passthrough) {
      passthrough = true;
      continue;
    }

    if (!passthrough && token.startsWith('-') && token !== '-') {
      let name: string;
      let inline: string | undefined;
      if (token.startsWith('--')) {
        const eq = token.indexOf('=');
        name = token.slice(2, eq < 0 ? undefined : eq);
        inline = eq < 0 ? undefined : token.slice(eq + 1);
      } else {
        // A shorthand flag must be global or belong to this command. `-v` works only before a command.
        const letter = token[1];
        name = aliases[letter] ?? '';
        if (!name || !((name in global && !(command && name === 'version')) || name in (defs[command] ?? {})))
          throw new Error(`unknown shorthand flag: '${letter}' in ${token}`);

        // `-n=false` carries a value, and `-ny` is read as `-n -y`.
        if (token.length > 2) {
          if (token[2] === '=') inline = token.slice(3);
          else {
            argv = [...argv.slice(0, i + 1), '-' + token.slice(2), ...argv.slice(i + 1)];
          }
        }
      }

      const type = (name === 'version' && command ? undefined : global[name]) ?? defs[command]?.[name];
      if (!type) throw new Error('unknown flag: --' + name);
      if (type === 'bool') {
        // Accepts the same spellings as Go's `strconv.ParseBool` and reports errors in its words.
        const value = inline ?? 'true';
        const short = Object.entries(aliases).find(([, long]) => long === name)?.[0];
        const label = (short ? '-' + short + ', ' : '') + '--' + name;
        if (!/^(true|false|1|0|t|f|TRUE|FALSE|T|F|True|False)$/.test(value))
          throw new Error(
            `invalid argument ${JSON.stringify(value)} for ${JSON.stringify(label)} flag: strconv.ParseBool: parsing ${JSON.stringify(value)}: invalid syntax`,
          );
        flags.set(name, [/^(true|1|t)$/i.test(value) ? 'true' : 'false']);
      } else {
        const value = inline ?? argv[++i];
        if (value === undefined) throw new Error('flag needs an argument: --' + name);
        flags.set(name, type === 'array' ? [...(flags.get(name) ?? []), value] : [value]);
      }
    } else if (!command) {
      if (!names.has(token)) throw new Error(`unknown command ${JSON.stringify(token)} for "frost"`);
      command = token;
    } else args.push(token);
  }

  return { command, args, flags };
}

const bool = (p: Parsed, name: string) => p.flags.get(name)?.[0] === 'true';
const string = (p: Parsed, name: string) => p.flags.get(name)?.[0] ?? '';

// Running commands

// Parses `argv` and runs the command. Errors are thrown for `execute` to print.
export async function run(argv: string[], ctx = new Context()): Promise<void> {
  const parsed = parse([...argv]);
  if (bool(parsed, 'help') || (!parsed.command && !bool(parsed, 'version'))) {
    rootHelp(ctx.fmt, config.dir(), ctx.width);
    return;
  }
  if (bool(parsed, 'version')) {
    ctx.fmt.write('Frost version ' + ctx.version + '\n');
    return;
  }

  // The config module reads these folders from the environment.
  if (string(parsed, 'config-dir')) process.env.FROST_CONFIG_DIR = string(parsed, 'config-dir');
  if (string(parsed, 'cache-dir')) process.env.FROST_CACHE_DIR = string(parsed, 'cache-dir');

  if (['init', 'backup', 'status', 'browse', 'update'].includes(parsed.command) && parsed.args.length)
    throw new Error(`unknown command ${JSON.stringify(parsed.args[0])} for "frost ${parsed.command}"`);
  if (parsed.command === 'key' && parsed.args.length !== 1)
    throw new Error(`accepts 1 arg(s), received ${parsed.args.length}`);

  // Runs the background process that applies a schedule change once a running scheduled backup finishes. Help leaves
  // its flag out, like backup's `--scheduled`.
  if (parsed.command === 'config' && bool(parsed, 'after-backup')) return syncAfterBackup(ctx);

  // Changes made to `config.toml` outside Frost take effect before the command runs. `init` writes its own settings,
  // `config get` prints only the value for scripts and a scheduled backup applies them itself.
  // With `--json`, notes about them go to stderr, so stdout holds only the JSON.
  const action = parsed.args[0] ?? '';
  if (parsed.command !== 'init' && !(parsed.command === 'config' && action === 'get') && !bool(parsed, 'scheduled')) {
    const write = ctx.fmt.write;
    if (bool(parsed, 'json')) ctx.fmt.write = ctx.error;
    try {
      await applyConfigEdits(
        ctx,
        ['backup', 'restore', 'status', 'browse', 'delete'].includes(parsed.command) ||
          (parsed.command === 'key' && ['verify', 'import'].includes(action)),
      );
    } finally {
      ctx.fmt.write = write;
    }
  }

  switch (parsed.command) {
    case 'init':
      return runInit(ctx);
    case 'backup':
      return runBackup(ctx, {
        paths: parsed.flags.get('path') ?? [],
        exclude: parsed.flags.get('exclude') ?? [],
        dryRun: bool(parsed, 'dry-run'),
        noVerify: bool(parsed, 'no-verify'),
        scheduled: bool(parsed, 'scheduled'),
        logFile: string(parsed, 'log-file'),
      });
    case 'restore':
      return runRestore(ctx, parsed.args, {
        beside: bool(parsed, 'beside'),
        to: string(parsed, 'to'),
        overwrite: bool(parsed, 'overwrite'),
        yes: bool(parsed, 'yes'),
        computer: string(parsed, 'computer'),
      });
    case 'status':
      return runStatus(ctx, bool(parsed, 'verify'), bool(parsed, 'all'), bool(parsed, 'json'));
    case 'delete':
      return runDelete(ctx, parsed.args, { dryRun: bool(parsed, 'dry-run'), yes: bool(parsed, 'yes') });
    case 'browse':
      // The TUI loads only when it's needed.
      if (ctx.hooks.browser) return ctx.hooks.browser(ctx);
      return (await import('./tui.js')).runBrowser(ctx);
    case 'config':
      return runConfig(ctx, parsed.args, bool(parsed, 'show-secrets'));
    case 'key':
      return runKey(ctx, parsed.args[0]);
    case 'update':
      return runUpdate(ctx, bool(parsed, 'check'));
  }
}

// Errors

// Replaces a rejected Permafrost key or a failed lookup of the default server, even one buried in an error's causes,
// with advice on fixing it. The server's own reason comes first when it gave one.
function plainError(err: unknown): unknown {
  if (permafrostLookupFailed(err)) return new Error(cantReachPermafrost);
  if (err instanceof APIError && err.status === 401)
    return new Error(
      'the Permafrost access key was rejected' +
        (err.detail ? ': ' + err.detail + '.' : ' (it may be invalid or expired).') +
        ' Run `frost init` to reconfigure storage with a valid key',
    );
  if ((err as Error)?.cause) {
    const mapped = plainError((err as Error).cause);
    if (mapped !== (err as Error).cause) return mapped;
  }
  return err;
}

// Runs one command and returns its exit code, printing any error it throws.
export async function execute(argv = process.argv.slice(2), options: ContextOptions = {}): Promise<number> {
  const ctx = new Context(options);

  // Windows consoles need ANSI sequences switched on. The original console mode comes back at the end.
  const console = ctx.hooks.enableANSI();
  ctx.setANSI(ctx.ansiOK && console.ansiOK);

  try {
    await run(argv, ctx);
    return 0;
  } catch (err) {
    // When stdout and stderr share a terminal, the error closes the open block with └. Otherwise it stands on its own.
    const closes = ctx.fmt.blockOpen && ctx.outputTTY && ctx.errorTTY;
    ctx.error((closes ? '' : '\n') + ctx.fmt.errorLine(plainError(err), closes) + '\n\n');
    return 1;
  } finally {
    try {
      await ctx.closePrompts();
    } finally {
      console.restore();
    }
  }
}
