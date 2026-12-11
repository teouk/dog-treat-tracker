/**
 * What a person typed into a DEPO cell.
 *
 *   "120"  set DEPO to exactly 120
 *   "+50"  50 more than now (a delivery put away)
 *   "-12"  12 fewer than now, never below zero (stock pulled)
 *
 * Relative entries are sent to the API as `{ adjust }`, which applies them
 * inside one SQL statement, so they add to whatever is stored at that moment
 * rather than to a figure this browser may have loaded minutes ago.
 */
export const DEPO_MAX = 1_000_000;

export type DepoEntry =
  | { kind: 'empty' }
  | { kind: 'invalid' }
  | { kind: 'absolute'; target: number }
  | { kind: 'relative'; delta: number; target: number };

const RELATIVE = /^\s*([+\-−])\s*(\d+)\s*$/;
const ABSOLUTE = /^\s*(\d+)\s*$/;

export function parseDepoEntry(text: string, current: number): DepoEntry {
  if (text.trim() === '') return { kind: 'empty' };

  const rel = RELATIVE.exec(text);
  if (rel) {
    const n = parseInt(rel[2], 10);
    if (!Number.isFinite(n) || n > DEPO_MAX) return { kind: 'invalid' };
    const delta = rel[1] === '+' ? n : -n;
    const target = Math.min(DEPO_MAX, Math.max(0, current + delta));
    return { kind: 'relative', delta, target };
  }

  const abs = ABSOLUTE.exec(text);
  if (abs) {
    const target = parseInt(abs[1], 10);
    if (!Number.isFinite(target) || target > DEPO_MAX) return { kind: 'invalid' };
    return { kind: 'absolute', target };
  }

  return { kind: 'invalid' };
}

/**
 * Keep what can form an entry: digits, plus one sign at the very start.
 * A typographic minus (as pasted from a document) counts as "-".
 */
export function sanitizeDepoInput(raw: string): string {
  const text = raw.replace(/−/g, '-');
  const sign = /^\s*[+-]/.test(text) ? text.trim()[0] : '';
  return sign + text.replace(/[^\d]/g, '');
}

/** "+5" / "-5", or "" for zero — the form a relative entry is shown in. */
export function formatDelta(delta: number): string {
  if (delta === 0) return '';
  return delta > 0 ? `+${delta}` : `-${Math.abs(delta)}`;
}
