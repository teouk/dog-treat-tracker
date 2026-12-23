import type { HistoryEntry } from '@/lib/history';

/** Manual edits by one person this close together read as one stock count. */
const SESSION_GAP_MS = 10 * 60_000;

export type AdjRow = {
  id: number; sku: string; delta: number; before_qty: number; after_qty: number;
  reason: string | null; adjusted_by: string | null; source: string;
  created_at: string; name: string | null; variant: string | null;
};
const iso = (v: string | Date) => new Date(v).toISOString();

/** 'set exact' is the API's default reason and says nothing to a reader. */
function usefulReason(reason: string | null) {
  return reason && reason !== 'set exact' ? reason : null;
}

/**
 * Fold manual and outbound adjustment rows into entries.
 *
 * Rows arrive newest first. Manual edits group into one entry per person per
 * sitting; outbound rows group per shipment (they share a reason) from the
 * same sync.
 */
export function groupAdjustments(rows: AdjRow[]): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  let current: { entry: HistoryEntry; oldest: number; key: string } | null = null;

  for (const row of rows) {
    const t = new Date(row.created_at).getTime();
    const kind = row.source === 'outbound' ? 'transfer' : row.source === 'sale' ? 'sale' : 'manual';
    // One confirmation writes all its rows at the same instant.
    const scope = kind === 'transfer' ? row.reason || '' : kind === 'sale' ? iso(row.created_at) : '';
    const key = `${kind}|${row.adjusted_by || ''}|${scope}`;

    if (!current || current.key !== key || current.oldest - t > SESSION_GAP_MS) {
      const toShopify = kind === 'transfer' && /shopify/i.test(row.reason || '');
      const entry: HistoryEntry = {
        id: `${kind[0]}-${row.id}`,
        type: kind,
        at: iso(row.created_at),
        by: row.adjusted_by,
        title: kind === 'transfer' ? (toShopify ? 'Sent to Shopify' : 'Sent to FBA')
          : kind === 'sale' ? (row.delta > 0 ? 'Sales undone' : 'Shop sales') : 'Manual DEPO edit',
        detail: kind === 'manual' ? null : row.reason,
        note: null,
        locations: kind === 'transfer' ? ['DEPO', toShopify ? 'Shopify' : 'FBA'] : ['DEPO'],
        measured: 'DEPO',
        ok: true,
        net: 0,
        lines: [],
      };
      entries.push(entry);
      current = { entry, oldest: t, key };
    }

    current.oldest = t;
    current.entry.net += row.delta;
    current.entry.lines.push({
      sku: row.sku,
      name: row.name,
      variant: row.variant,
      before: row.before_qty,
      delta: row.delta,
      after: row.after_qty,
      at: iso(row.created_at),
      reason: kind === 'manual' ? usefulReason(row.reason) : null,
    });
  }

  for (const e of entries) {
    // Read a stock count in the order it was done.
    e.lines.reverse();
    if (e.type === 'manual' && e.lines.length > 1) e.title = 'Manual DEPO edits';
  }
  return entries;
}

