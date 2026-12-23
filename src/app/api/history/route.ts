import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';
import type { HistoryEntry, HistoryLine, HistoryResponse, Location } from '@/lib/history';
import { groupAdjustments, type AdjRow } from '@/lib/history-group';

const CAP = { adjustments: 4000, receipts: 500, runs: 500 };

type ReceiptRow = {
  id: number; reference: string | null; supplier: string | null; note: string | null;
  received_by: string | null; created_at: string;
  items: Array<{ sku: string; quantity: number; before_qty: number; after_qty: number; name: string | null; variant: string | null }>;
};
type RunRow = {
  id: number; channel: 'amazon' | 'shopify' | 'ebay'; kind: string; ok: boolean;
  summary: string | null; triggered_by: string | null; created_at: string;
  items: Array<{ sku: string; before_qty: number; after_qty: number; name: string | null; variant: string | null }>;
};

const iso = (v: string | Date) => new Date(v).toISOString();

const CHANNEL_LOCATION: Record<RunRow['channel'], Location> = {
  amazon: 'FBA', shopify: 'Shopify', ebay: 'eBay',
};

function runTitle(r: RunRow) {
  const base = r.channel === 'amazon'
    ? r.kind === 'full'
      ? 'Full Amazon refresh'
      : r.triggered_by === 'cron' ? 'Nightly Amazon stock sync' : 'Amazon stock sync'
    : r.triggered_by === 'cron'
      ? r.channel === 'shopify' ? 'Nightly Shopify stock sync' : 'Nightly eBay stock sync'
      : r.channel === 'shopify' ? 'Shopify stock sync' : 'eBay stock sync';
  return r.ok ? base : `${base} failed`;
}

/**
 * GET — the unified stock history, newest first.
 *
 *   ?since=<ISO date>|all   start of the window (default: the last 30 days)
 *
 * Searching and filtering by type happen in the browser against this window,
 * so they respond instantly while typing.
 */
export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  await ensureSchema();
  const sql = getDb();

  // The browser sends the start of its own local day, so "Today" means today
  // where the warehouse is rather than in the server's timezone.
  const sinceParam = request.nextUrl.searchParams.get('since');
  const parsed = sinceParam && sinceParam !== 'all' ? new Date(sinceParam) : null;
  const allTime = sinceParam === 'all';
  const since = allTime
    ? new Date(0)
    : parsed && !Number.isNaN(parsed.getTime())
      ? parsed
      : new Date(Date.now() - 30 * 86_400_000);
  const sinceIso = since.toISOString();

  const [adjustments, receipts, runs] = await Promise.all([
    sql`
      SELECT a.id, a.sku, a.delta, a.before_qty, a.after_qty, a.reason, a.adjusted_by,
             COALESCE(a.source, 'manual') AS source, a.created_at,
             COALESCE(NULLIF(btrim(i.shop_name), ''), i.product_name) AS name,
             COALESCE(NULLIF(btrim(i.shop_variant), ''), i.variant_label) AS variant
      FROM stock_adjustments a
      LEFT JOIN inventory i ON i.sku = a.sku
      -- Delivery lines are read from bulk_receipts below, with their note and supplier.
      WHERE COALESCE(a.source, 'manual') IN ('manual', 'outbound', 'sale')
        AND a.created_at >= ${sinceIso}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ${CAP.adjustments}
    `.then(rows => rows as AdjRow[]),
    sql`
      SELECT r.id, r.reference, r.supplier, r.note, r.received_by, r.created_at,
             COALESCE(
               json_agg(
                 json_build_object(
                   'sku', it.sku, 'quantity', it.quantity,
                   'before_qty', it.before_qty, 'after_qty', it.after_qty,
                   'name', COALESCE(NULLIF(btrim(inv.shop_name), ''), inv.product_name),
                   'variant', COALESCE(NULLIF(btrim(inv.shop_variant), ''), inv.variant_label)
                 ) ORDER BY it.id
               ) FILTER (WHERE it.id IS NOT NULL), '[]'
             ) AS items
      FROM bulk_receipts r
      LEFT JOIN bulk_receipt_items it ON it.receipt_id = r.id
      LEFT JOIN inventory inv          ON inv.sku = it.sku
      WHERE r.created_at >= ${sinceIso}
      GROUP BY r.id
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT ${CAP.receipts}
    `.then(rows => rows as ReceiptRow[]),
    sql`
      SELECT s.id, s.channel, s.kind, s.ok, s.summary, s.triggered_by, s.created_at,
             COALESCE(
               json_agg(
                 json_build_object(
                   'sku', it.sku, 'before_qty', it.before_qty, 'after_qty', it.after_qty,
                   'name', COALESCE(NULLIF(btrim(inv.shop_name), ''), inv.product_name),
                   'variant', COALESCE(NULLIF(btrim(inv.shop_variant), ''), inv.variant_label)
                 ) ORDER BY it.id
               ) FILTER (WHERE it.id IS NOT NULL), '[]'
             ) AS items
      FROM sync_runs s
      LEFT JOIN sync_run_items it ON it.run_id = s.id
      LEFT JOIN inventory inv     ON inv.sku = it.sku
      WHERE s.created_at >= ${sinceIso}
        AND s.channel = 'amazon' -- old Shopify and eBay runs are kept, not shown
      GROUP BY s.id
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT ${CAP.runs}
    `.then(rows => rows as RunRow[]),
  ]);

  const entries: HistoryEntry[] = [
    ...groupAdjustments(adjustments),

    ...receipts.map((r): HistoryEntry => {
      const lines: HistoryLine[] = r.items.map(it => ({
        sku: it.sku, name: it.name, variant: it.variant,
        before: it.before_qty, delta: it.quantity, after: it.after_qty,
        at: iso(r.created_at), reason: null,
      }));
      return {
        id: `d-${r.id}`,
        type: 'delivery',
        at: iso(r.created_at),
        by: r.received_by,
        title: r.reference ? `Delivery ${r.reference}` : `Delivery #${r.id}`,
        detail: r.supplier ? `from ${r.supplier}` : null,
        note: r.note,
        locations: ['DEPO'],
        measured: 'DEPO',
        ok: true,
        net: lines.reduce((s, l) => s + l.delta, 0),
        lines,
      };
    }),

    ...runs.map((r): HistoryEntry => {
      const lines: HistoryLine[] = r.items.map(it => ({
        sku: it.sku, name: it.name, variant: it.variant,
        before: it.before_qty, delta: it.after_qty - it.before_qty, after: it.after_qty,
        at: iso(r.created_at), reason: null,
      }));
      return {
        id: `s-${r.id}`,
        type: 'sync',
        at: iso(r.created_at),
        by: r.triggered_by,
        title: runTitle(r),
        detail: r.summary,
        note: null,
        locations: [CHANNEL_LOCATION[r.channel]],
        measured: CHANNEL_LOCATION[r.channel],
        ok: r.ok,
        net: lines.reduce((s, l) => s + l.delta, 0),
        lines,
      };
    }),
  ];

  entries.sort((a, b) => b.at.localeCompare(a.at));

  const body: HistoryResponse = {
    entries,
    since: allTime ? null : sinceIso,
    capped:
      adjustments.length >= CAP.adjustments ||
      receipts.length >= CAP.receipts ||
      runs.length >= CAP.runs,
  };
  return NextResponse.json(body);
}
