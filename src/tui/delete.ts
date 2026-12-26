// Holds the delete dialog's state and draws its content. The browser handles its keys and wraps it in a box.

import { ago, localTime } from '../core/time.js';
import { height, humanBytes, printable } from '../ui/text.js';
import type { BrowserModel } from './browser.js';
import { fill, hint, pad, para, spinner, stack, style, type Style } from './render.js';
import type { DeletePlan, Snapshot } from './types.js';

export class DeleteState {
  phase: 'confirm' | 'running' = 'confirm';
  top = 0;
  done = 0;
  total = 0;

  constructor(
    public snap: Snapshot,
    public shown: string,
    public plan: DeletePlan,
    // The other computer's name when the snapshot isn't from this one.
    public foreign: string,
    // Whether this is the newest snapshot its computer has.
    public newest: boolean,
  ) {}
}

export const freed = (bytes: number): string => (bytes ? 'about ' + humanBytes(bytes) : 'almost nothing');

export function deleteContent(m: BrowserModel): string {
  const d = m.del!;
  const w = m.dialogW(64);
  const lines: string[] = [];
  const paragraph = (st: Style, s: string) => lines.push(...para(st, s, w).split('\n'));

  if (d.phase === 'running') {
    const share = d.total ? Math.min(Math.trunc((100 * d.done) / d.total), 100) : 0;
    const barW = Math.max(w - 5, 0);
    const filled = Math.trunc((barW * share) / 100);
    return stack(
      pad(spinner(m.spin) + style('text', ' Deleting ' + d.shown + '...'), w),
      fill(w),
      pad(
        style('selected', ' '.repeat(filled)) +
          style('faded', '·'.repeat(barW - filled)) +
          style('text', String(share).padStart(4) + '%'),
        w,
      ),
    );
  }

  paragraph('bold', `Delete ${d.shown}?`);
  paragraph('dim', `taken ${localTime(d.snap.time)}, ${ago(d.snap.time)}`);
  // The warning comes first, so a window too short for the rest still shows it.
  const roomy = m.areaH() >= 12;
  if (roomy) lines.push(fill(w));
  paragraph('caution', "This can't be undone.");
  paragraph('text', `Frees ${freed(d.plan.bytes)}, the data no other snapshot uses.`);
  if (d.foreign) paragraph('caution', `This snapshot is from ${printable(d.foreign)}, not this computer.`);
  if (d.newest) paragraph('caution', `This is the newest snapshot from ${d.foreign ? 'that' : 'this'} computer.`);
  if (d.plan.damaged) paragraph('caution', "Its file list is damaged, so some of its data can't be found and stays.");
  if (d.plan.locksOut)
    paragraph(
      'caution',
      "Older versions of Frost can't open this storage afterwards. Update your other computers first.",
    );
  return stack(...lines);
}

export const deleteHints = (m: BrowserModel): string[] =>
  m.del?.phase === 'running'
    ? []
    : [
        hint('y', 'delete'),
        hint('esc', 'keep it'),
        ...(m.dialogMaxTop(height(deleteContent(m))) > 0 ? [hint('↑↓', 'scroll')] : []),
      ];
