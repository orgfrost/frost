// Formats local times and relative elapsed times for the CLI, the TUI and error messages. Years are padded to four
// digits, and negative years keep their minus sign, so far-off or damaged timestamps still line up.

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

// Lists the ways a local time can be written, using 2026-03-04 05:06:07 on a Wednesday as the example.
//
//   minute    2026-03-04 05:06
//   second    2026-03-04 05:06:07
//   date      2026-03-04
//   time      05:06
//   heading   Wed 04 Mar 2026
export type TimeForm = 'minute' | 'second' | 'date' | 'time' | 'heading';

export function localTime(t: string | Date, form: TimeForm = 'minute'): string {
  const d = new Date(t);
  const y = d.getFullYear();
  const year = (y < 0 ? '-' : '') + String(Math.abs(y)).padStart(4, '0');
  const date = `${year}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  switch (form) {
    case 'date':
      return date;
    case 'time':
      return time;
    case 'heading':
      return `${weekdays[d.getDay()]} ${pad(d.getDate())} ${months[d.getMonth()]} ${year}`;
    case 'second':
      return `${date} ${time}:${pad(d.getSeconds())}`;
    default:
      return `${date} ${time}`;
  }
}

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

// Formats roughly how long ago a time was, using "just now" under a minute, then minutes, hours up to two days and then
// days, like "5m ago". The CLI and the TUI both word it this way.
export function ago(t: string | Date, now = Date.now()): string {
  const d = now - new Date(t).getTime();
  if (d < minute) return 'just now';
  if (d < hour) return Math.trunc(d / minute) + 'm ago';
  if (d < 2 * day) return Math.trunc(d / hour) + 'h ago';
  return Math.trunc(d / day) + 'd ago';
}
