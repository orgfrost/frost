// Measures, cuts and formats text for the terminal, shared by the CLI and the TUI. Widths count terminal cells. Wide
// characters take two, combining marks none and escape sequences nothing.

import { cellWidths } from './cell-widths.js';

// Escapes and untrusted text

// Removes CSI sequences (such as colours) and OSC sequences ended by BEL or ST.
export const strip = (s: string): string =>
  s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '');

// Makes untrusted text, such as file names and server messages, safe to print. Lone surrogates become U+FFFD and
// control characters become '?', so the text can't move the cursor or inject escape sequences.
export const printable = (s: string): string => s.toWellFormed().replace(/\p{Cc}/gu, '?');

// Measuring

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Splits text into user-perceived characters. Printable ASCII skips the segmenter because it's much faster.
export function graphemes(s: string): string[] {
  return /^[\x20-\x7e]*$/.test(s) ? [...s] : [...segmenter.segment(s)].map(v => v.segment);
}

// Counts terminal cells taken by one grapheme. A character followed by VS16 (U+FE0F) shows as a wide emoji. Otherwise
// the first code point decides, using the table in cell-widths.ts, and anything not listed there is one cell.
export function graphemeWidth(g: string): number {
  if (!g) return 0;
  const first = g.codePointAt(0)!;
  const following = g.codePointAt(first > 0xffff ? 2 : 1);
  if (first > 0x1f && following === 0xfe0f) return 2;

  // Runs a binary search over the sorted ranges.
  let low = 0;
  let high = cellWidths.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const [start, end, result] = cellWidths[middle];
    if (first < start) high = middle - 1;
    else if (first > end) low = middle + 1;
    else return result;
  }
  return 1;
}

// Screens measure the same strings many times per frame. The cache holds up to 1024 strings of at most 2048 characters
// and drops the oldest entry when it's full.
const widths = new Map<string, number>();

// Returns the width in cells of the widest line, ignoring escape sequences.
export function width(s: string): number {
  const cached = widths.get(s);
  if (cached !== undefined) return cached;

  const plain = strip(s);
  let result = 0;
  for (const line of plain.split('\n'))
    result = Math.max(
      result,
      /^[\x20-\x7e]*$/.test(line) ? line.length : graphemes(line).reduce((n, g) => n + graphemeWidth(g), 0),
    );

  if (s.length <= 2048) {
    if (widths.size >= 1024) widths.delete(widths.keys().next().value!);
    widths.set(s, result);
  }
  return result;
}

// Counts the rows in a block of text.
export const height = (s: string): number => s.split('\n').length;

// Cutting

// Returns the longest start of `s` that fits in `w` cells, without splitting a grapheme.
export function headCells(s: string, w: number): string {
  let out = '';
  let n = 0;
  for (const g of graphemes(s)) {
    const d = graphemeWidth(g);
    if (n + d > w) break;
    out += g;
    n += d;
  }
  return out;
}

// Returns the longest end of `s` that fits in `w` cells, without splitting a grapheme.
export function tailCells(s: string, w: number): string {
  if (w <= 0) return '';
  let out = '';
  let n = 0;
  for (const g of graphemes(s).reverse()) {
    const d = graphemeWidth(g);
    if (n + d > w) break;
    out = g + out;
    n += d;
  }
  return out;
}

// Fits plain text in `w` cells, ending with '...' when it's cut.
export function truncate(s: string, w: number): string {
  s = printable(s);
  if (width(s) <= w) return s;
  return w <= 3 ? headCells(s, Math.max(w, 0)) : headCells(s, w - 3) + '...';
}

// Fits plain text in `w` cells, starting with '...' when it's cut. Paths use this so the file name stays visible.
export function truncateLeft(s: string, w: number): string {
  s = printable(s);
  if (width(s) <= w) return s;
  return w <= 3 ? tailCells(s, w) : '...' + tailCells(s, w - 3);
}

// Cuts styled text to `w` cells and keeps its escape sequences. When it cuts text that had any styling, it ends with a
// reset so the colour doesn't leak.
export function cutStyled(s: string, w: number): string {
  let out = '';
  let n = 0;
  let colored = false;
  for (const token of s.match(/\x1b\[[0-?]*[ -/]*[@-~]|[^\x1b]+/g) ?? []) {
    if (token.startsWith('\x1b')) {
      out += token;
      colored = true;
      continue;
    }
    for (const g of graphemes(token)) {
      const d = graphemeWidth(g);
      if (n + d > w) return out + (colored ? '\x1b[0m' : '');
      out += g;
      n += d;
    }
  }
  return out;
}

// Formatting values

// Capitalises a message and adds a full stop unless it already ends with punctuation.
export function sentence(s: string): string {
  s = s.trim();
  if (!s) return '';
  return s[0].toUpperCase() + s.slice(1) + (/[.?!]$/.test(s) ? '' : '.');
}

// Formats sizes in decimal units with one decimal place, such as '4.1 MB'.
export function humanBytes(n: number): string {
  if (n < 1000) return n + ' B';
  let div = 1000;
  let exp = 0;
  for (let m = Math.trunc(n / 1000); m >= 1000; m = Math.trunc(m / 1000)) {
    div *= 1000;
    exp++;
  }
  const value = n / div;

  // `toFixed` rounds an exact .25 up to .3, but the recorded output rounds halves to even and shows .2.
  return (value % 1 === 0.25 ? Math.trunc(value) + '.2' : value.toFixed(1)) + ' ' + 'kMGTPE'[exp] + 'B';
}
