// Formats CLI output using the rail layout that every command prints with, alongside the path, count and time helpers
// its rows use. Styles are foreground only, so output reads on light and dark terminals. Only the TUI paints a
// background.

import os from 'node:os';
import path from 'node:path';
import { colorSequence, palette, type ColorProfile } from '../ui/colors.js';
import { cutStyled, printable, strip, width } from '../ui/text.js';

export type Writer = (text: string) => void;

// Paths, counts and times

// Shows a slash-separated path with backslashes on Windows.
export const nativePath = (p: string): string => (process.platform === 'win32' ? p.replaceAll('/', '\\') : p);

// Shortens a path in the home folder to start with `~`. A slash-separated path keeps its slashes.
export function tildify(p: string): string {
  const h = os.homedir();
  if (p === h) return '~';
  if (p.startsWith(h + path.sep)) return '~' + p.slice(h.length);
  if (p.startsWith(h.replaceAll('\\', '/') + '/')) return '~/' + p.slice(h.length + 1);
  return p;
}

export const humanCount = (n: number): string => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export const plural = (n: number, thing: string): string =>
  n === 1 ? '1 ' + thing : humanCount(n) + ' ' + thing + 's';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

// Formats a rough duration in minutes, hours up to two days and then days. It words times ahead, as in "in 5m"; past
// times use `ago` in `core/time.ts`.
export function relative(ms: number): string {
  if (ms < minute) return 'moments';
  if (ms < hour) return Math.trunc(ms / minute) + 'm';
  if (ms < 2 * day) return Math.trunc(ms / hour) + 'h';
  return Math.trunc(ms / day) + 'd';
}

export const inTime = (time: number, now = Date.now()) => (time < now ? 'overdue' : 'in ' + relative(time - now));

// Formats the UTC time placed in front of each line a scheduled run logs, like "[2026-03-04T05:06:07Z] ".
export const logStamp = (now = new Date()): string => '[' + now.toISOString().replace(/\.\d{3}Z$/, 'Z') + '] ';

// Progress

// Redraws one progress line in place. It stays a cell short of the terminal's width so the line never wraps.
export function statusLine(write: Writer, s: string, columns = 0): void {
  const room = Math.max(0, columns - 1);
  write('\r\x1b[K' + (columns && width(s) > room ? cutStyled(s, room) : s));
}

// Formatting and blocks

// Writes output and styles text. `blockOpen` tells the error printer whether a block still needs closing.
export class Format {
  blockOpen = false;

  constructor(
    public write: Writer,
    public colors = false,
    public profile: ColorProfile = 'truecolor',
  ) {}

  // Styles multi-line text one line at a time and pads it to its widest line.
  style(s: string, hex?: string, bold = false): string {
    const colored = this.colors && this.profile !== 'ascii';
    const params = [bold ? '1' : '', hex ? colorSequence(hex, this.profile) : ''].filter(Boolean).join(';');
    const prefix = '\x1b[' + params + 'm';
    const paint = (line: string) => (colored && line ? prefix + line + '\x1b[0m' : line);
    if (!s.includes('\n')) return paint(s);
    const lines = s.split('\n');
    const widest = lines.reduce((w, line) => Math.max(w, width(line)), 0);
    return lines.map(line => paint(line) + ' '.repeat(widest - width(line))).join('\n');
  }

  dim(s: string): string {
    return this.style(s, palette.subtle);
  }

  bold(s: string): string {
    return this.style(s, undefined, true);
  }

  good(s: string): string {
    return this.style(s, palette.cliOK);
  }

  caution(s: string): string {
    return this.style(s, palette.cliWarn);
  }

  error(s: string): string {
    return this.style(s, palette.cliBad, true);
  }

  // The rail is the accent-coloured line down the left of a block.
  rail(s: string): string {
    return this.style(s, palette.cliAccent);
  }

  railed(s: string): string {
    return this.rail('│') + '  ' + s;
  }

  // Prints a one-line result, with a blank line before and after.
  single(s: string): void {
    this.write('\n' + s + '\n\n');
  }

  // Prints the └ line that ends a block. Later lines of the message are indented to sit under its first line.
  closeLine(s: string): string {
    return (
      this.rail('└') +
      (s
        ? '  ' +
          s
            .split('\n')
            .map((l, i) => (i && l ? '   ' + l : l))
            .join('\n')
        : '')
    );
  }

  // Replaces control characters in error messages, which can carry text from storage or the filesystem.
  errorText(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    return msg.split('\n').map(printable).join('\n');
  }

  errorLine(err: unknown, closes = false): string {
    const s = this.error('error:') + ' ' + this.errorText(err);
    return closes ? this.closeLine(s) : s;
  }

  block(): Block {
    return new Block(this);
  }
}

// Draws a railed block. ┌ opens it with a bold title, │ holds rows, ├ starts a section and └ closes it. Row labels are
// padded to `width` so their values line up.
export class Block {
  width = 12;

  constructor(public fmt: Format) {}

  open(title: string, meta = ''): void {
    this.fmt.write(
      '\n' + this.fmt.rail('┌') + '  ' + this.fmt.bold(title) + (meta ? '  ' + this.fmt.dim(meta) : '') + '\n',
    );
    this.fmt.blockOpen = true;
  }

  section(title: string): void {
    this.fmt.write(this.fmt.rail('├') + '  ' + this.fmt.bold(title) + '\n');
  }

  gap(): void {
    this.fmt.write(this.fmt.rail('│') + '\n');
  }

  line(s: string): void {
    this.mark(this.fmt.rail('│'), s);
  }

  ok(s: string): void {
    this.mark(this.fmt.good('●'), s);
  }

  warn(s: string): void {
    this.mark(this.fmt.caution('▲'), s);
  }

  fail(s: string): void {
    this.mark(this.fmt.error('■'), s);
  }

  // Writes text behind a marker. Later lines go behind the rail, indented by `indent`. Blank lines get no trailing
  // spaces.
  mark(glyph: string, s: string, indent = ''): void {
    s.split('\n').forEach((l, i) => {
      const g = i ? this.fmt.rail('│') : glyph;
      if (i) l = indent + l;
      this.fmt.write(g + (strip(l).trim() ? '  ' + l : '') + '\n');
    });
  }

  row(label: string, value: string): void {
    this.markedRow(this.fmt.rail('│'), label, value);
  }

  warnRow(label: string, value: string): void {
    this.markedRow(this.fmt.caution('▲'), label, value);
  }

  failRow(label: string, value: string): void {
    this.markedRow(this.fmt.error('■'), label, value);
  }

  private markedRow(glyph: string, label: string, value: string) {
    this.mark(glyph, this.fmt.dim(label.padEnd(this.width)) + ' ' + value, ' '.repeat(this.width + 1));
  }

  close(s = ''): void {
    this.fmt.write(this.fmt.closeLine(s) + '\n\n');
    this.fmt.blockOpen = false;
  }
}
