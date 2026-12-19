// Renders TUI styles, layout, wrapping and footer hints. Every block is built from styled text rows that paint the TUI
// background, so screens fill the window without holes. Measuring and cutting text lives in `src/ui/text.ts`, and the
// palette in `src/ui/colors.ts`.

import { homedir } from 'node:os';
import { colorSequence, palette } from '../ui/colors.js';
import { cutStyled, graphemes, graphemeWidth, height, printable, truncateLeft, width } from '../ui/text.js';
import { rawWordmark } from '../ui/wordmark.js';

// Styles

export type Style =
  | 'base'
  | 'text'
  | 'dim'
  | 'faded'
  | 'bold'
  | 'good'
  | 'caution'
  | 'error'
  | 'title'
  | 'selected'
  | 'key'
  | 'redacted'
  | 'removed'
  | 'goodBold'
  | 'warnBold'
  | 'link';

// Each style is `[foreground, background, bold, underline]`. `base` has no foreground and only paints the background.
const styles: Record<Style, [string | undefined, string, boolean?, boolean?]> = {
  base: [undefined, palette.ter],
  text: [palette.pri, palette.ter],
  dim: [palette.muted, palette.ter],
  faded: [palette.subtle, palette.ter],
  bold: [palette.pri, palette.ter, true],
  good: [palette.ok, palette.ter],
  caution: [palette.warn, palette.ter],
  error: [palette.bad, palette.ter, true],
  title: [palette.ter, palette.pri, true],
  selected: [palette.sec, palette.pri],
  key: [palette.ter, palette.pri, true],
  redacted: [palette.sec, palette.sec],
  removed: [palette.bad, palette.ter],
  goodBold: [palette.ok, palette.ter, true],
  warnBold: [palette.warn, palette.ter, true],
  link: [palette.pri, palette.ter, true, true],
};

// Wraps each line in its own colour sequence, so a multi-line value stays styled on every row. Empty lines stay empty,
// and titles get a space of padding on each side.
export function style(kind: Style, value: string): string {
  const [fg, bg, bold, underline] = styles[kind];
  if (kind === 'title') value = ' ' + value + ' ';
  const params = [
    bold ? '1' : '',
    underline ? '4' : '',
    fg ? colorSequence(fg, 'truecolor') : '',
    colorSequence(bg, 'truecolor', true),
  ]
    .filter(Boolean)
    .join(';');
  return value
    .split('\n')
    .map(s => (s ? '\x1b[' + params + 'm' + s + '\x1b[0m' : ''))
    .join('\n');
}

// Layout

// Pads with plain spaces for text that gets styled afterwards.
export function padPlain(s: string, w: number): string {
  return s + ' '.repeat(Math.max(w - width(s), 0));
}

// Builds a `w` by `h` block of background.
export function fill(w: number, h = 1): string {
  if (w <= 0 || h <= 0) return '';
  return Array(h)
    .fill(style('base', ' '.repeat(Math.trunc(w))))
    .join('\n');
}

// Builds one row of background.
export const blank = (w: number): string => fill(w);

// Makes one row exactly `w` cells wide, padding with background or cutting.
export function pad(s: string, w: number): string {
  const d = w - width(s);
  if (d > 0) return s + fill(d);
  if (d < 0) return cutStyled(s, w);
  return s;
}

// Stacks blocks top to bottom and pads them to the widest one.
export function stack(...blocks: string[]): string {
  const w = Math.max(0, ...blocks.map(width));
  return blocks.flatMap(b => b.split('\n').map(l => pad(l, w))).join('\n');
}

// Lays blocks out left to right with gap cells between them. Shorter blocks are padded down to the tallest.
export function side(gap: number, ...blocks: string[]): string {
  const h = Math.max(0, ...blocks.map(height));
  const ws = blocks.map(width);
  const rows = blocks.map(b => b.split('\n'));
  return Array.from({ length: h }, (_, i) => rows.map((r, j) => pad(r[i] ?? '', ws[j])).join(fill(gap))).join('\n');
}

// Crops a block to at most `w` by `h` cells.
export function clip(s: string, w: number, h: number): string {
  return s
    .split('\n')
    .slice(0, Math.max(h, 0))
    .map(l => cutStyled(l, Math.max(w, 0)))
    .join('\n');
}

// Places a block in a `w` by `h` area of background, centred by default. A block wider than `w` isn't cut.
export function place(
  w: number,
  h: number,
  s: string,
  align: 'left' | 'center' = 'center',
  vertical: 'top' | 'center' = 'center',
): string {
  const sw = width(s);
  const sh = height(s);
  const x = align === 'left' ? 0 : Math.max(Math.floor((w - sw) / 2), 0);
  const y = vertical === 'top' ? 0 : Math.max(Math.floor((h - sh) / 2), 0);
  const rows = s.split('\n').map(l => pad(fill(x) + pad(l, sw), Math.max(w, sw + x)));
  return [...Array(y).fill(fill(w)), ...rows, ...Array(Math.max(h - y - sh, 0)).fill(fill(w))].join('\n');
}

// Centres a block across `w` cells and keeps its own height.
export const centerRow = (w: number, s: string): string => place(w, height(s), s);

// Draws content in a box with sharp corners. `options.w` and `options.h` size the inside, and long lines wrap to fit.
// The border is `pri` when focused, `subtle` when idle and the error colour when `options.error` is set.
export function box(
  content: string,
  focused = false,
  options: { w?: number; h?: number; padX?: number; padY?: number; error?: boolean } = {},
): string {
  const px = options.padX ?? 1;
  const py = options.padY ?? 0;
  const w = Math.max(options.w ?? width(content) + px * 2, px * 2);
  const h = Math.max(options.h ?? height(content) + py * 2, 0);
  const st: Style = options.error ? 'removed' : focused ? 'text' : 'faded';

  const rows = content.split('\n').flatMap(l => {
    if (width(l) <= w - 2 * px) return [l];
    return wrapStyled(l, w - 2 * px);
  });
  const inner = [...Array(py).fill(''), ...rows, ...Array(py).fill('')];
  while (inner.length < h) inner.push('');

  const edge = (a: string, b: string) => style(st, a + '─'.repeat(w) + b);
  return [
    edge('┌', '┐'),
    ...inner.map(l => style(st, '│') + fill(px) + pad(l, w - 2 * px) + fill(px) + style(st, '│')),
    edge('└', '┘'),
  ].join('\n');
}

// Wrapping

export function wrapPlain(s: string, w: number): string[] {
  return wrapStyled(printable(s), w);
}

// Word-wraps styled text to `w` cells per line. Escape sequences travel with the next word, hyphens are break points
// and words longer than a line are split. The frozen TUI fixtures pin these exact break rules.
export function wrapStyled(s: string, w: number): string[] {
  if (w < 1) return [s];

  // `out` holds finished text, and `current` counts the cells on its last line. `word` and `space` wait until the next
  // break decides which line they go on.
  let out = '';
  let word = '';
  let space = '';
  let current = 0;
  let wordWidth = 0;
  let spaceWidth = 0;
  const addSpace = () => {
    out += space;
    current += spaceWidth;
    space = '';
    spaceWidth = 0;
  };
  const addWord = () => {
    if (!word) return;
    addSpace();
    out += word;
    current += wordWidth;
    word = '';
    wordWidth = 0;
  };
  const newline = () => {
    out += '\n';
    current = 0;
    space = '';
    spaceWidth = 0;
  };

  for (const token of s.match(/\x1b\[[0-?]*[ -/]*[@-~]|[^\x1b]+/g) ?? []) {
    if (token.startsWith('\x1b')) {
      word += token;
      continue;
    }
    for (const g of graphemes(token)) {
      const n = graphemeWidth(g);
      const ascii = g.length === 1 && g.charCodeAt(0) < 128;
      if (g === '\n') {
        // Keeps trailing space only when it still fits on the line.
        if (!wordWidth) {
          if (current + spaceWidth <= w) out += space;
          space = '';
          spaceWidth = 0;
        }
        addWord();
        newline();
      } else if (g !== ' ' && /^\s$/u.test(g)) {
        // Whitespace ends a word. A non-breaking space stays inside it.
        addWord();
        space += g;
        spaceWidth += n;
      } else if (g === '-') {
        // A hyphen commits the word before it, so the line can break after the hyphen. On a full line the hyphen stays
        // with the pending word instead.
        addSpace();
        if (current + wordWidth >= w) {
          word += g;
          wordWidth += n;
        } else {
          addWord();
          out += g;
          current += n;
        }
      } else {
        // Words longer than a line are split. ASCII splits once the word is exactly `w` cells, and wide characters
        // split before the word would pass `w`. A word that no longer fits moves to the next line.
        if (ascii && current === w) newline();
        if (!ascii && wordWidth + n > w) addWord();
        word += g;
        wordWidth += n;
        if (ascii && wordWidth === w) addWord();
        if (current + wordWidth + spaceWidth > w) newline();
      }
    }
  }

  if (!wordWidth) {
    if (current + spaceWidth <= w) out += space;
    space = '';
    spaceWidth = 0;
  }
  addWord();
  return out.split('\n');
}

// Renders a wrapped paragraph in one style, padding every line to `w` so the background is solid.
export function para(st: Style, s: string, w: number, centered = false): string {
  return wrapPlain(s, w)
    .map(l =>
      style(st, centered ? padPlain(' '.repeat(Math.max(Math.floor((w - width(l)) / 2), 0)) + l, w) : padPlain(l, w)),
    )
    .join('\n');
}

// Footer hints, lists and spinners

// Represents a footer shortcut such as '[h] help'.
export const hint = (key: string, label: string): string => style('bold', '[' + key + ']') + style('dim', ' ' + label);

// Joins hints three cells apart and drops them from the end until the row fits in `w`.
export function joinFit(hints: string[], w: number): string {
  hints = [...hints];
  while (hints.length) {
    const s = hints.join(fill(3));
    if (width(s) <= w) return s;
    hints.pop();
  }
  return '';
}

// Fits hints in `w` cells by shrinking the gaps from three cells to one, then dropping the second to last hint. The
// last hint goes only when it can't fit on its own.
export function fitHints(hints: string[], w: number): string {
  hints = [...hints];
  while (hints.length > 1) {
    for (const n of [3, 2, 1]) {
      const s = hints.join(fill(n));
      if (width(s) <= w) return s;
    }
    hints.splice(hints.length - 2, 1);
  }
  return joinFit(hints, w);
}

// Returns the first visible row of an `n`-row list in an `h`-row window, keeping the cursor near the middle.
export const windowTop = (cur: number, n: number, h: number): number =>
  n <= h ? 0 : Math.max(0, Math.min(cur - Math.trunc(h / 2), n - h));

// Returns one frame of the busy spinner, which the terminal advances every 100 ms.
export const spinner = (frame: number): string => style('bold', ['|', '/', '-', '\\'][frame % 4]);

// Values

// Shows the home folder as ~ and cuts long paths from the left. On Windows the home folder matches case-insensitively,
// with either kind of slash.
export function shortPath(p: string, w: number, home = homedir(), platform = process.platform): string {
  if (w <= 0) return '';
  if (!p) return '/';
  for (const h of [home.replaceAll('\\', '/'), home]) {
    if (
      (platform === 'win32' ? p.slice(0, h.length).toLowerCase() === h.toLowerCase() : p.startsWith(h)) &&
      (p.length === h.length || '/\\'.includes(p[h.length]))
    ) {
      p = '~' + p.slice(h.length);
      break;
    }
  }
  return truncateLeft(p, w);
}

// Draws the wordmark when it fits in `w` by `h` cells, or a small title tag when it doesn't.
export function logo(w: number, h: number): string {
  const mark = rawWordmark();
  return width(mark) > w || height(mark) > h ? style('title', 'FROST') : style('text', mark);
}
