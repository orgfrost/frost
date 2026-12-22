// Installs the recurring `backup --scheduled` job with launchd on macOS, Task Scheduler on Windows and a systemd user
// timer or a crontab line elsewhere. With catch-up on, each scheduler also starts the job after a missed run, and the
// job itself decides whether a backup is due. Every scheduler command goes through a runner, so tests never touch a
// real scheduler or lingering.

import { randomUUID } from 'node:crypto';
import { access, readFile, writeFile, unlink, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run, checked, type Runner } from './command.js';
import { openRoot } from './fs-root.js';

// Runs start every `every` milliseconds counted from `hour`:`minute` local time, and weekly runs start on `day`, where
// 0 is Sunday.
export interface Times {
  every: number;
  hour: number;
  minute: number;
  day: number;
}

interface Job extends Times {
  binary: string;
  script?: string;
  catchUp: boolean;
  configDir?: string;
  cacheDir?: string;
  logFile?: string;
}

export const hour = 3_600_000;
const launchdLabel = 'st.getfro.frost';
const systemdUnit = 'frost-backup';
const cronMarker = '# frost-backup';
const taskName = 'frost backup';

// Frost appends this to the timer file when it turns lingering on, so removing the timer knows to turn it off again.
// Deleting the timer by hand loses this record.
export const lingerMarker =
  "# frost turned on lingering (loginctl enable-linger) so this timer runs while you're logged out, and turns it off when it removes the timer.";

interface ScheduleOptions {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  runner?: Runner;
  uid?: number;
  now?: () => Date;
}

// Quoting

function xmlEscape(s: string): string {
  return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

// Quotes a string using POSIX single quotes. An embedded quote becomes '\''.
export function shellQuote(s: string): string {
  return "'" + s.replaceAll("'", "'\\''") + "'";
}

// Quotes one argument so `CommandLineToArgvW` reads it back unchanged. Backslashes before a quote and at the end are
// doubled, because the closing quote follows them.
export function windowsQuote(s: string): string {
  return (
    '"' +
    s
      .replace(/(\\*)"/g, (_, slashes: string) => slashes.repeat(2) + '\\"')
      .replace(/\\+$/, slashes => slashes.repeat(2)) +
    '"'
  );
}

// Run times

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n: number) => String(n).padStart(2, '0');

// Intervals round down to whole hours. A week or more runs weekly, a day or more daily and an hour or less hourly.
// Anything in between runs every N hours.
const hoursOf = (t: Times) => Math.trunc(t.every / hour);

// The hours of the day when runs under a day apart start include the configured hour and every interval before and
// after it. Frost's intervals all divide a day evenly.
function runHours(t: Times): number[] {
  const h = Math.max(1, hoursOf(t));
  const hours: number[] = [];
  for (let at = t.hour % h; at < 24; at += h) hours.push(at);
  return hours;
}

// Returns the run times on one local day, earliest first.
function runsOn(t: Times, y: number, m: number, d: number): Date[] {
  const h = hoursOf(t);
  if (h >= 168) return new Date(y, m, d).getDay() === t.day ? [new Date(y, m, d, t.hour, t.minute)] : [];
  if (h >= 24) return [new Date(y, m, d, t.hour, t.minute)];
  return runHours(t).map(at => new Date(y, m, d, at, t.minute));
}

// Returns the latest run time at or before `at`, or the earliest one after it, on the local clock. Every schedule runs
// at least weekly, so eight days always hold one.
function findRun(t: Times, at: Date, after: boolean): Date {
  for (let i = 0; i <= 8; i++) {
    const day = new Date(at.getFullYear(), at.getMonth(), at.getDate() + (after ? i : -i));
    const runs = runsOn(t, day.getFullYear(), day.getMonth(), day.getDate());
    const found = after ? runs.find(r => r > at) : runs.filter(r => r <= at).at(-1);
    if (found) return found;
  }
  throw new Error('schedule has no run time');
}

export const runBefore = (t: Times, at: Date): Date => findRun(t, at, false);
export const runAfter = (t: Times, at: Date): Date => findRun(t, at, true);

function humanEvery(t: Times): string {
  const h = hoursOf(t);
  const at = pad(t.hour) + ':' + pad(t.minute);
  if (h >= 168) return `weekly on ${weekdays[t.day]} at ${at}`;
  if (h >= 24) return `daily at ${at}`;
  return h <= 1 ? `hourly at :${pad(t.minute)}` : `every ${h} hours from ${at}`;
}

export function onCalendar(t: Times): string {
  const h = hoursOf(t);
  const at = (hours: string) => `*-*-* ${hours}:${pad(t.minute)}:00`;
  if (h >= 168) return weekdays[t.day].slice(0, 3) + ' ' + at(pad(t.hour));
  if (h >= 24) return at(pad(t.hour));
  return at(h <= 1 ? '*' : runHours(t).map(pad).join(','));
}

// Cron has no way to catch up a missed run. With catch-up on, it starts Frost every 15 minutes from the configured
// minute instead, and Frost decides whether a backup is due or was missed. Weekly days count from 0 for Sunday.
export function cronSpec(t: Times, catchUp = false): string {
  const h = hoursOf(t);
  if (catchUp)
    return (
      [0, 15, 30, 45]
        .map(q => (t.minute + q) % 60)
        .sort((a, b) => a - b)
        .join(',') + ' * * * *'
    );
  if (h >= 168) return `${t.minute} ${t.hour} * * ${t.day}`;
  if (h >= 24) return `${t.minute} ${t.hour} * * *`;
  return `${t.minute} ${h <= 1 ? '*' : runHours(t).join(',')} * * *`;
}

// Definitions for each scheduler

// Only the Windows task passes `--log-file`. Both launchd and cron send output to the log themselves, and systemd keeps
// it in the journal.
function argumentsFor(j: Job, windows = false): string[] {
  const args = [...(j.script ? [j.script] : []), 'backup', '--scheduled'];
  if (j.configDir) args.push('--config-dir', j.configDir);
  if (j.cacheDir) args.push('--cache-dir', j.cacheDir);
  if (windows && j.logFile) args.push('--log-file', j.logFile);
  return args;
}

// Returns true for arguments that are user paths (the script and each path flag's value). Those get quoted; fixed words
// like `backup` stay bare.
function argumentValue(j: Job, args: string[], i: number): boolean {
  return Boolean(j.script && i === 0) || ['--config-dir', '--cache-dir', '--log-file'].includes(args[i - 1] ?? '');
}

// Generates one calendar entry per run time. Unlike `StartInterval`, which skips a run due while the Mac sleeps,
// `StartCalendarInterval` runs it on wake, once however many it missed.
function launchdCalendar(t: Times): string {
  const h = hoursOf(t);
  const times: Record<string, number>[] =
    h >= 168
      ? [{ Weekday: t.day, Hour: t.hour, Minute: t.minute }]
      : h >= 24
        ? [{ Hour: t.hour, Minute: t.minute }]
        : h <= 1
          ? [{ Minute: t.minute }]
          : runHours(t).map(at => ({ Hour: at, Minute: t.minute }));
  const entry = (fields: Record<string, number>) =>
    '\t\t<dict>\n' +
    Object.entries(fields)
      .map(([key, value]) => `\t\t\t<key>${key}</key>\n\t\t\t<integer>${value}</integer>\n`)
      .join('') +
    '\t\t</dict>';
  return `\t<key>StartCalendarInterval</key>\n\t<array>\n${times.map(entry).join('\n')}\n\t</array>`;
}

// Defines a launchd agent that runs on the calendar above as a background process with low-priority I/O, sending stdout
// and stderr to the log file. With catch-up on, `RunAtLoad` also starts it at login, which catches a run missed while
// the Mac was off.
export function launchdPlist(j: Job): string {
  const args = [j.binary, ...argumentsFor(j)].map(s => `\t\t<string>${xmlEscape(s)}</string>`);
  const log = xmlEscape(j.logFile ?? '');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t<string>${launchdLabel}</string>`,
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...args,
    '\t</array>',
    launchdCalendar(j),
    ...(j.catchUp ? ['\t<key>RunAtLoad</key>', '\t<true/>'] : []),
    '\t<key>ProcessType</key>',
    '\t<string>Background</string>',
    '\t<key>LowPriorityIO</key>',
    '\t<true/>',
    '\t<key>StandardOutPath</key>',
    `\t<string>${log}</string>`,
    '\t<key>StandardErrorPath</key>',
    `\t<string>${log}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// Defines a oneshot service at low CPU and idle I/O priority, along with a timer for it. A run due while the machine
// sleeps starts on wake. With catch-up on, `Persistent` also starts a run missed while the machine was off.
// `RandomizedDelaySec` spreads starts over 5 minutes.
export function systemdUnits(j: Job): { service: string; timer: string } {
  // Paths are double-quoted with C-style escapes, and % is doubled so systemd doesn't expand specifiers. systemd
  // substitutes $ variables in arguments but not in the executable path, so only arguments double $. The callback stops
  // `replaceAll` from reading '$$' as a single '$'. The `:` prefix that turns substitution off needs systemd 242, so
  // older releases couldn't run the unit.
  const quote = (s: string) => JSON.stringify(s.replaceAll('%', '%%'));
  const argument = (s: string) => JSON.stringify(s.replaceAll('%', '%%').replaceAll('$', () => '$$'));
  const raw = argumentsFor(j);
  const args = raw.map((s, i) => (argumentValue(j, raw, i) ? argument(s) : s));
  const service = [
    '[Unit]',
    'Description=frost backup',
    '',
    '[Service]',
    'Type=oneshot',
    `ExecStart=${quote(j.binary)} ${args.join(' ')}`,
    'Nice=10',
    'IOSchedulingClass=idle',
    '',
  ];
  const timer = [
    '[Unit]',
    `Description=Run frost backup ${humanEvery(j)}`,
    '',
    '[Timer]',
    `OnCalendar=${onCalendar(j)}`,
    `Persistent=${j.catchUp}`,
    'RandomizedDelaySec=300',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ];
  return { service: service.join('\n'), timer: timer.join('\n') };
}

// Cron removes the escape before %, even inside shell quotes. Put each escaped % outside the single-quoted segments so
// a preceding literal backslash can't hide its escape from cron.
export function cronLine(j: Job): string {
  const quote = (s: string) => shellQuote(s).replaceAll('%', "'\\%'");
  const raw = argumentsFor(j);
  const args = raw.map((s, i) => (argumentValue(j, raw, i) ? quote(s) : s));
  const command = `${quote(j.binary)} ${args.join(' ')} >> ${quote(j.logFile ?? '')} 2>&1`;
  return `${cronSpec(j, j.catchUp)} ${command} ${cronMarker}`;
}

// A comment mentioning the marker belongs to the user, even when the marker is its last text.
function isFrostCronLine(line: string): boolean {
  const value = line.trim();
  return !value.startsWith('#') && value.endsWith(' ' + cronMarker);
}

// Drops Frost's line from a crontab and keeps everything else, with one trailing newline, or returns '' when nothing is
// left.
export function stripCron(text: string): string {
  const keep = text
    .split('\n')
    .filter(s => !isFrostCronLine(s))
    .join('\n');
  return keep.trim() ? keep.replace(/\n+$/, '') + '\n' : '';
}

export function taskCommand(j: Job): { command: string; args: string } {
  const raw = argumentsFor(j, true);
  const args = raw.map((s, i) => (argumentValue(j, raw, i) ? windowsQuote(s) : s));
  return { command: windowsQuote(j.binary), args: args.join(' ') };
}

// Uses local time with no zone, so the trigger follows the machine's clock.
function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
}

// Generates Task Scheduler 1.2 XML. A `CalendarTrigger` starts at the next run time and repeats daily, or weekly on the
// configured day. Under a day, each day's start also repeats every N hours for that day, so runs keep the same clock
// times after a daylight saving change.
export function taskXML(j: Job, now = new Date()): string {
  const { command, args } = taskCommand(j);
  const h = hoursOf(j);
  const repeat = [
    '      <Repetition>',
    `        <Interval>PT${Math.max(1, h)}H</Interval>`,
    '        <Duration>P1D</Duration>',
    '      </Repetition>',
  ];
  const weekly = [
    '      <ScheduleByWeek>',
    '        <WeeksInterval>1</WeeksInterval>',
    '        <DaysOfWeek>',
    `          <${weekdays[j.day]}/>`,
    '        </DaysOfWeek>',
    '      </ScheduleByWeek>',
  ];
  const daily = ['      <ScheduleByDay>', '        <DaysInterval>1</DaysInterval>', '      </ScheduleByDay>'];

  // The task runs as the logged-in user with least privilege. It skips a run while one is running and doesn't run on
  // battery. With catch-up on, it starts a run it missed as soon as it can. Task Scheduler stops a task after three days
  // unless told otherwise, and a big first backup can take longer, so PT0S lifts the limit.
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Author>frost</Author>',
    `    <Description>Runs frost backup ${humanEvery(j)}. frost created this task. To remove it, run frost config set schedule.enabled false.</Description>`,
    `    <URI>\\${taskName}</URI>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <CalendarTrigger>',
    `      <StartBoundary>${localDate(runAfter(j, now))}</StartBoundary>`,
    ...(h < 24 ? repeat : []),
    ...(h >= 168 ? weekly : daily),
    '    </CalendarTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>true</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>true</StopIfGoingOnBatteries>',
    `    <StartWhenAvailable>${j.catchUp}</StartWhenAvailable>`,
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${xmlEscape(command)}</Command>`,
    `      <Arguments>${xmlEscape(args)}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\n');
}

// Encodes as UTF-16LE with a byte order mark, matching the XML declaration.
export function utf16File(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
}

// Files

// These file helpers treat a missing file as absent, empty or already removed.
async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function optionalRead(p: string): Promise<string> {
  try {
    return await readFile(p, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
}

async function removeFile(p: string): Promise<void> {
  try {
    await unlink(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

// Replaces the definition through its retained parent, so an existing link never redirects a write.
async function writeDefinition(destination: string, data: string): Promise<void> {
  const directory = await openRoot(path.dirname(destination), { create: true, mode: 0o755, trustedFinalLink: true });
  const temporary = '.frost-' + randomUUID();
  try {
    const file = directory.open(temporary, { write: true, create: true, exclusive: true, mode: 0o644 });
    try {
      file.writeFile(data);
      file.sync();
    } finally {
      file.close();
    }
    directory.rename(temporary, directory, path.basename(destination));
    if (process.platform !== 'win32') directory.sync();
  } finally {
    try {
      directory.remove(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    } finally {
      directory.close();
    }
  }
}

// Installing

// Installs, removes and checks the job for one user. Options override the platform, home folder, environment, uid,
// clock and command runner.
export class Scheduler {
  private readonly runner: Runner;
  private readonly platform: NodeJS.Platform;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly uid: number;

  constructor(private readonly options: ScheduleOptions = {}) {
    this.runner = options.runner ?? run;
    this.platform = options.platform ?? process.platform;
    this.home = options.home ?? os.homedir();
    this.env = options.env ?? process.env;
    this.uid = options.uid ?? process.getuid?.() ?? 0;
  }

  private get plistPath(): string {
    return path.join(this.home, 'Library', 'LaunchAgents', launchdLabel + '.plist');
  }

  private get unitDir(): string {
    return path.join(this.env.XDG_CONFIG_HOME || path.join(this.home, '.config'), 'systemd', 'user');
  }

  // Linux uses a systemd user timer when the user manager answers and cron otherwise.
  async kind(): Promise<string> {
    if (this.platform === 'darwin') return 'launchd';
    if (this.platform === 'win32') return 'Task Scheduler';
    try {
      return (await this.runner('systemctl', ['--user', 'show-environment'])).code === 0 ? 'systemd' : 'cron';
    } catch {
      return 'cron';
    }
  }

  private async linger(on: boolean): Promise<void> {
    await checked(this.runner, 'loginctl', [
      '--no-ask-password',
      on ? 'enable-linger' : 'disable-linger',
      String(this.uid),
    ]);
  }

  // Works out whether Frost owns lingering, given the old timer's text. A marker there means it already does. Lingering
  // that's already on belongs to someone else. Otherwise Frost turns it on and claims it. `enabled` says whether this
  // call turned it on. Any failure claims nothing.
  async claimLinger(old: string): Promise<{ ours: boolean; enabled: boolean }> {
    if (old.includes(lingerMarker)) return { ours: true, enabled: false };
    try {
      const r = await this.runner('loginctl', ['show-user', String(this.uid), '--property=Linger', '--value']);
      // Only a confirmed disabled state is ours to change. An unreadable or unfamiliar reply could hide lingering that
      // was already enabled by the user or another application.
      if (r.code || r.stdout.trim() !== 'no') return { ours: false, enabled: false };
      await this.linger(true);
      return { ours: true, enabled: true };
    } catch {
      return { ours: false, enabled: false };
    }
  }

  // Turns lingering off, best effort, only when the removed timer carried Frost's marker.
  async releaseLinger(old: string): Promise<void> {
    if (old.includes(lingerMarker)) {
      try {
        await this.linger(false);
      } catch {}
    }
  }

  // `crontab -l` exits 1 with "no crontab for <user>" when the user has none.
  private async readCrontab(): Promise<string> {
    const r = await this.runner('crontab', ['-l']);
    if (r.code === 1 && r.stderr.trim().startsWith('no crontab for ')) return '';
    if (r.code) throw new Error(`reading crontab: ${r.stderr.trim()}`);
    return r.stdout;
  }

  async install(j: Job): Promise<void> {
    // A line break or NUL in a path could break out of a definition.
    for (const value of [j.binary, j.script ?? '', j.configDir ?? '', j.cacheDir ?? '', j.logFile ?? '']) {
      if (/[\r\n\x00]/.test(value)) throw new Error("scheduler paths can't contain line breaks or NUL");
    }
    if (!Number.isFinite(j.every) || j.every < hour) throw new Error('schedule interval must be at least an hour');
    const ranges: [number, number][] = [
      [j.hour, 23],
      [j.minute, 59],
      [j.day, 6],
    ];
    if (ranges.some(([value, max]) => !Number.isInteger(value) || value < 0 || value > max))
      throw new Error('schedule time must be a valid hour, minute and weekday');

    switch (await this.kind()) {
      case 'launchd': {
        // Unloads any copy that's already loaded, then loads the new one.
        await writeDefinition(this.plistPath, launchdPlist(j));
        try {
          await this.runner('launchctl', ['bootout', `gui/${this.uid}`, this.plistPath]);
        } catch {}
        const r = await this.runner('launchctl', ['bootstrap', `gui/${this.uid}`, this.plistPath]);
        if (r.code) throw new Error(`launchctl bootstrap: ${(r.stderr || r.stdout).trim()}`);
        break;
      }
      case 'systemd': {
        // Claims lingering before writing the timer, so the marker can go in it. If anything fails, lingering goes back
        // off only when this call turned it on.
        const timer = path.join(this.unitDir, systemdUnit + '.timer');
        const claimed = await this.claimLinger(await optionalRead(timer));
        const units = systemdUnits(j);
        try {
          await writeDefinition(path.join(this.unitDir, systemdUnit + '.service'), units.service);
          await writeDefinition(timer, units.timer + (claimed.ours ? lingerMarker + '\n' : ''));
          await checked(this.runner, 'systemctl', ['--user', 'daemon-reload']);
          await checked(this.runner, 'systemctl', ['--user', 'enable', '--now', systemdUnit + '.timer']);
        } catch (e) {
          if (claimed.enabled) {
            try {
              await this.linger(false);
              // A timer written before registration failed must no longer claim the grant we just rolled back.
              // Otherwise a retry skips enabling lingering again.
              const current = await optionalRead(timer);
              if (current.includes(lingerMarker))
                await writeDefinition(timer, current.replace(lingerMarker + '\n', ''));
            } catch {}
          }
          throw e;
        }
        break;
      }
      case 'cron':
        await checked(this.runner, 'crontab', ['-'], stripCron(await this.readCrontab()) + cronLine(j) + '\n');
        break;
      default: {
        // `schtasks` reads the task from a UTF-16 XML file in a private temporary folder.
        const dir = await mkdtemp(path.join(j.cacheDir || os.tmpdir(), 'task-'));
        try {
          const file = path.join(dir, 'task.xml');
          await writeFile(file, utf16File(taskXML(j, this.options.now?.())), { mode: 0o600 });
          await checked(this.runner, 'schtasks', ['/Create', '/F', '/TN', taskName, '/XML', file]);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }
    }
  }

  // Unloading is best effort for launchd and systemd. On Windows, a task that's already gone counts as removed.
  async remove(): Promise<void> {
    switch (await this.kind()) {
      case 'launchd':
        await this.runner('launchctl', ['bootout', `gui/${this.uid}`, this.plistPath]).catch(() => {});
        await removeFile(this.plistPath);
        break;
      case 'systemd': {
        const timer = path.join(this.unitDir, systemdUnit + '.timer');
        const old = await optionalRead(timer);
        await this.runner('systemctl', ['--user', 'disable', '--now', systemdUnit + '.timer']).catch(() => {});
        await Promise.all([removeFile(timer), removeFile(path.join(this.unitDir, systemdUnit + '.service'))]);
        await this.runner('systemctl', ['--user', 'daemon-reload']).catch(() => {});
        await this.releaseLinger(old);
        break;
      }
      case 'cron':
        await checked(this.runner, 'crontab', ['-'], stripCron(await this.readCrontab()));
        break;
      default: {
        // A failed delete only matters when the task is still there. Checking first avoids parsing `schtasks` messages,
        // which are translated on non-English Windows.
        const r = await this.runner('schtasks', ['/Delete', '/F', '/TN', taskName]);
        if (r.code && (await this.runner('schtasks', ['/Query', '/TN', taskName])).code === 0)
          throw new Error(`schtasks: ${(r.stderr || r.stdout).trim()}`);
      }
    }
  }

  async installed(): Promise<boolean> {
    switch (await this.kind()) {
      case 'launchd':
        // Switching Frost off under Login Items unloads the job but leaves its plist, so launchd must still have it
        // loaded too.
        if (!(await exists(this.plistPath))) return false;
        try {
          return (await this.runner('launchctl', ['print', `gui/${this.uid}/${launchdLabel}`])).code === 0;
        } catch {
          return false;
        }
      case 'systemd':
        if (!(await exists(path.join(this.unitDir, systemdUnit + '.timer')))) return false;
        try {
          return (
            (await this.runner('systemctl', ['--user', 'is-active', '--quiet', systemdUnit + '.timer'])).code === 0
          );
        } catch {
          return false;
        }
      case 'cron':
        return (await this.readCrontab().catch(() => '')).split('\n').some(isFrostCronLine);
      default:
        try {
          return (await this.runner('schtasks', ['/Query', '/TN', taskName])).code === 0;
        } catch {
          return false;
        }
    }
  }
}

// Provides shortcuts that act on the real system with default options.
export const kind = () => new Scheduler().kind();
export const install = (j: Job) => new Scheduler().install(j);
export const remove = () => new Scheduler().remove();
export const installed = () => new Scheduler().installed();
