// Defines how Frost names itself to other programs, including the script the scheduler and background processes run and
// commands to paste into a shell.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Returns the script Frost runs itself with. An installed package uses its launcher, which always runs the active
// version. A source build uses this folder's `main.js` directly.
export const frostScript = (): string =>
  process.env.FROST_APP_ROOT
    ? path.join(process.env.FROST_APP_ROOT, 'launch.mjs')
    : fileURLToPath(new URL('./main.js', import.meta.url));

// Builds a command that can be pasted into a shell without expanding its arguments.
export function frostCommand(args: string[], platform: NodeJS.Platform = process.platform): string {
  // Older PowerShell drops empty arguments, strips double quotes and misreads a trailing backslash inside quotes.
  // Restore paths are normalised first; settings with these forms use the editor.
  if (platform === 'win32' && args.some(s => !s || /["\r\n]/.test(s) || (/\s/.test(s) && s.endsWith('\\'))))
    throw new Error('use frost config edit for this value');
  if (platform === 'win32' && args.some(s => /[$`%!&|<>^()]/.test(s)))
    return '& ' + [process.execPath, frostScript(), ...args].map(s => "'" + s.replaceAll("'", "''") + "'").join(' ');
  const quote =
    platform === 'win32'
      ? (s: string) => (/^[\w.:\\/-]+$/.test(s) ? s : '"' + s + '"')
      : (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : "'" + s.replaceAll("'", "'\\''") + "'");
  return ['frost', ...args.map(quote)].join(' ');
}
