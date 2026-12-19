// Reads the Frost and Icebreaker wordmarks once from assets/wordmarks. Icebreaker is the hidden game.

import { readFileSync } from 'node:fs';

const marks = new Map<boolean, string>();

// Holds the wordmark as stored, keeping the blank row of spaces at the bottom of each asset file. Setup measures it
// with that row included.
export function rawWordmark(game = false): string {
  let mark = marks.get(game);
  if (mark === undefined) {
    mark = readFileSync(
      new URL('../../assets/wordmarks/' + (game ? 'icebreaker' : 'frost') + '-wordmark.txt', import.meta.url),
      'utf8',
    )
      .replaceAll('\r\n', '\n')
      .replace(/\n+$/, '');
    marks.set(game, mark);
  }
  return mark;
}

// Holds the wordmark without its trailing blank row.
export function wordmark(game = false): string {
  return rawWordmark(game).replace(/[\n ]+$/, '');
}
