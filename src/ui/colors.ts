// Defines Frost's colours and how much colour a terminal can show. The TUI paints in 24-bit colour, and the CLI writes
// foreground styles at whatever level the terminal supports. Both convert through the one table below.

import { release } from 'node:os';

// Defines how much colour a terminal shows, from none to 24-bit.
export type ColorProfile = 'ascii' | 'ansi' | 'ansi256' | 'truecolor';

// Palette

// Lists every colour Frost prints, giving its hex value, the 24-bit SGR value it's written as and its nearest
// 256-colour and 16-colour codes. `ter` is written one below its real blue (195, not 196), which the recorded output
// keeps.
const colors = {
  // TUI palette, chosen by the user
  pri: { hex: '#f2efe7', rgb: '242;239;231', ansi256: 230, ansi: 93 },
  sec: { hex: '#0a0a0b', rgb: '10;10;11', ansi256: 232, ansi: 30 },
  ter: { hex: '#1926c4', rgb: '25;38;195', ansi256: 20, ansi: 94 },
  muted: { hex: '#b1aea9', rgb: '177;174;169', ansi256: 145, ansi: 37 },
  subtle: { hex: '#797774', rgb: '121;119;116', ansi256: 102, ansi: 90 },

  // TUI status colours, not yet confirmed by the user
  ok: { hex: '#7ee787', rgb: '126;231;135', ansi256: 114, ansi: 92 },
  warn: { hex: '#f2cc60', rgb: '242;204;96', ansi256: 221, ansi: 93 },
  bad: { hex: '#ffa198', rgb: '255;161;152', ansi256: 216, ansi: 91 },

  // CLI accent and status markers, used by src/cli/format.ts
  cliAccent: { hex: '#4353ff', rgb: '67;83;255', ansi256: 63, ansi: 94 },
  cliOK: { hex: '#3fb950', rgb: '63;185;80', ansi256: 71, ansi: 32 },
  cliWarn: { hex: '#d29922', rgb: '210;153;34', ansi256: 172, ansi: 91 },
  cliBad: { hex: '#f85149', rgb: '248;81;73', ansi256: 203, ansi: 91 },
};

type Color = (typeof colors)[keyof typeof colors];

// Holds the palette by name as hex values.
export const palette = Object.fromEntries(Object.entries(colors).map(([name, c]) => [name, c.hex])) as Record<
  keyof typeof colors,
  string
>;

const byHex = new Map<string, Color>(Object.values(colors).map(c => [c.hex, c]));
const byRGB = new Map<string, Color>(Object.values(colors).map(c => [c.rgb, c]));

// Returns the SGR parameters for a palette colour at a profile, without the surrounding escape. ASCII gets none.
export function colorSequence(hex: string, profile: ColorProfile, background = false): string {
  if (profile === 'ascii') return '';
  const color = byHex.get(hex.toLowerCase());
  if (!color) throw new Error('unknown theme color ' + hex);
  if (profile === 'ansi') return String(color.ansi + (background ? 10 : 0));
  return (background ? '48' : '38') + (profile === 'ansi256' ? ';5;' + color.ansi256 : ';2;' + color.rgb);
}

// Terminal support

// Works out the terminal's colour profile. `NO_COLOR` and `CLICOLOR=0` turn colour off, and `CLICOLOR_FORCE` turns it
// on even without a terminal. CI output gets no colour unless forced.
export function terminalProfile(
  tty: boolean,
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  windowsVersion = release(),
): ColorProfile {
  const forced = !!env.CLICOLOR_FORCE && env.CLICOLOR_FORCE !== '0';
  if (env.NO_COLOR || (env.CLICOLOR === '0' && !forced)) return 'ascii';

  let profile: ColorProfile = 'ascii';
  if (tty && !env.CI) {
    if (platform === 'win32') {
      // Windows 10 build 10586 added ANSI support, and build 14931 added 24-bit colour. Older consoles get colour only
      // through ConEmu or ANSICON.
      const [major, , build] = windowsVersion.split('.').map(Number);
      if (env.ConEmuANSI === 'ON') profile = 'truecolor';
      else if (major < 10 || build < 10586) {
        if (env.ANSICON) profile = Number(env.ANSICON_VER) >= 181 ? 'ansi256' : 'ansi';
      } else profile = build < 14931 ? 'ansi256' : 'truecolor';
    } else {
      // Elsewhere `COLORTERM` decides first, then `TERM`. A screen `TERM` outside `tmux` means GNU screen, which can't
      // show 24-bit colour.
      const term = env.TERM ?? '';
      const color = (env.COLORTERM ?? '').toLowerCase();
      if (env.GOOGLE_CLOUD_SHELL === 'true') profile = 'truecolor';
      else if (color === '24bit' || color === 'truecolor')
        profile = term.startsWith('screen') && env.TERM_PROGRAM !== 'tmux' ? 'ansi256' : 'truecolor';
      else if (color === 'yes' || color === 'true') profile = 'ansi256';
      else if (['alacritty', 'contour', 'rio', 'wezterm', 'xterm-ghostty', 'xterm-kitty'].includes(term))
        profile = 'truecolor';
      else if (term === 'linux' || term === 'xterm') profile = 'ansi';
      else if (term.includes('256color')) profile = 'ansi256';
      else if (term.includes('color') || term.includes('ansi')) profile = 'ansi';
    }
  }

  return forced && profile === 'ascii' ? 'ansi' : profile;
}

// Rewrites a frame rendered in 24-bit colour for a terminal that supports less.
export function convertProfile(text: string, profile: ColorProfile): string {
  if (profile === 'truecolor') return text;
  if (profile === 'ascii') return text.replace(/\x1b\[[\d;]*m/g, '');
  return text.replace(
    /(38|48);2;(\d+);(\d+);(\d+)/g,
    (sequence: string, kind: string, r: string, g: string, b: string) => {
      const color = byRGB.get([r, g, b].join(';'));
      return color ? colorSequence(color.hex, profile, kind === '48') : sequence;
    },
  );
}
