/**
 * Shared date and number formatting. Times are always shown exactly — an
 * operations log needs "08:02", not "2 hours ago".
 */

const DAY = 86_400_000;

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function formatTime(d: Date) {
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/** "today 08:02", "yesterday 17:40", "24 Nov 09:15", "24 Nov 2025". */
export function formatWhen(d: Date, now: Date = new Date()) {
  const days = Math.round((startOfDay(now) - startOfDay(d)) / DAY);
  if (days === 0) return `today ${formatTime(d)}`;
  if (days === 1) return `yesterday ${formatTime(d)}`;
  if (d.getFullYear() !== now.getFullYear()) {
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${formatTime(d)}`;
}

/**
 * The shortest exact form, for status pills: "15:20" today, then "Yesterday",
 * "9 Dec", "9 Dec 2025". The full time goes in the pill's tooltip.
 */
export function formatShort(d: Date, now: Date = new Date()) {
  const days = Math.round((startOfDay(now) - startOfDay(d)) / DAY);
  if (days === 0) return formatTime(d);
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}

/** "Thu 11 Dec 2026, 15:20:34", for tooltips that need the exact moment. */
export function formatExact(d: Date) {
  return d.toLocaleString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

/** Day heading for the history log: "Today", "Yesterday", "Monday 24 November". */
export function formatDayHeading(d: Date, now: Date = new Date()) {
  const days = Math.round((startOfDay(now) - startOfDay(d)) / DAY);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long',
    ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  });
}

export function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/** Whole days since `d`, rounded down. */
export function daysSince(d: Date, now: Date = new Date()) {
  return Math.floor((now.getTime() - d.getTime()) / DAY);
}

export function signed(n: number) {
  if (n > 0) return `+${n.toLocaleString('en-GB')}`;
  if (n < 0) return `−${Math.abs(n).toLocaleString('en-GB')}`;
  return '0';
}

export function count(n: number) {
  return n.toLocaleString('en-GB');
}

export function plural(n: number, one: string, many = `${one}s`) {
  return `${count(n)} ${n === 1 ? one : many}`;
}

/**
 * A person's name from the email they sign in with, for the "by" column.
 * The nightly job records itself as 'cron'.
 */
export function actorName(by: string | null | undefined) {
  if (!by) return 'Automatic';
  if (by === 'cron') return 'Nightly schedule';
  const local = by.split('@')[0] || by;
  const first = local.split(/[._-]/)[0] || local;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

const GBP_WHOLE = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', maximumFractionDigits: 0 });
const GBP_PENCE = new Intl.NumberFormat('en-GB', { style: 'currency', currency: 'GBP', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Pounds: whole pounds for totals (£12,345), pence for a unit cost (£2.45). */
export function gbp(n: number, pence = false) {
  return (pence ? GBP_PENCE : GBP_WHOLE).format(n);
}
