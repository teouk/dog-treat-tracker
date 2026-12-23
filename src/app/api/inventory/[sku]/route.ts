import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';
import { syncWorkbookAfterStockChange } from '@/lib/workbook/auto-sync';
import { queueSheetWrite } from '@/lib/sheets/hooks';
import { hasMetaFields, parseMetaUpdate, type SkuDetail, type SkuEvent, type SkuEventKind } from '@/lib/sku-meta';

// Leaves room for the Google Sheet write that runs after the response.
export const maxDuration = 60;

/**
 * PATCH /api/inventory/:sku — adjust the manually-tracked shop stock, or the
 * SKU's own settings.
 *
 *   { adjust: -56 }      relative change, applied atomically in SQL
 *   { shop_stock: 100 }  absolute set
 *   { box_no, unit_cost, low_stock_threshold }
 *                        settings only, any subset; null clears one. Not
 *                        stock, so no adjustment is recorded and neither the
 *                        Google Sheet nor the workbook is written
 *
 * `adjust` is the preferred form: it computes the new value inside the
 * UPDATE, so two people adjusting the same SKU at once can't clobber each
 * other the way a read-modify-write from the client would. Stock is
 * clamped at zero rather than rejected, and every change is recorded in
 * stock_adjustments.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ sku: string }> }
) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  await ensureSchema();

  const { sku } = await params;
  const body = await request.json().catch(() => ({}));
  const sql = getDb();
  const actor = session.user?.email || null;
  const reason = typeof body.reason === 'string' && body.reason.trim()
    ? body.reason.trim().slice(0, 200)
    : null;

  const hasAdjust = body.adjust !== undefined;
  const hasSet = body.shop_stock !== undefined;

  if (hasAdjust && hasSet) {
    return NextResponse.json(
      { error: 'Send either adjust or shop_stock, not both' },
      { status: 400 }
    );
  }

  if (hasMetaFields(body)) {
    // Kept apart from stock changes so a settings save can never be mistaken
    // for a stock movement, in History or in the sheet.
    if (hasAdjust || hasSet) {
      return NextResponse.json(
        { error: 'Send stock changes and settings in separate requests' },
        { status: 400 }
      );
    }
    const parsed = parseMetaUpdate(body);
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const m = parsed.value;

    const rows = await sql`
      UPDATE inventory SET
        box_no = CASE WHEN ${'box_no' in m}::boolean
          THEN ${m.box_no ?? null}::text ELSE box_no END,
        unit_cost = CASE WHEN ${'unit_cost' in m}::boolean
          THEN ${m.unit_cost ?? null}::numeric ELSE unit_cost END,
        low_stock_threshold = CASE WHEN ${'low_stock_threshold' in m}::boolean
          THEN ${m.low_stock_threshold ?? null}::int ELSE low_stock_threshold END
      WHERE sku = ${sku}
      RETURNING
        NULLIF(btrim(box_no), '') AS box_no,
        unit_cost::float8         AS unit_cost,
        low_stock_threshold
    ` as Array<{ box_no: string | null; unit_cost: number | null; low_stock_threshold: number | null }>;

    if (rows.length === 0) return NextResponse.json({ error: 'SKU not found' }, { status: 404 });
    return NextResponse.json({ success: true, sku, ...rows[0] });
  }

  if (hasAdjust) {
    const delta = Number(body.adjust);
    if (!Number.isInteger(delta) || delta === 0) {
      return NextResponse.json({ error: 'adjust must be a non-zero integer' }, { status: 400 });
    }
    if (Math.abs(delta) > 1_000_000) {
      return NextResponse.json({ error: 'adjust out of range' }, { status: 400 });
    }

    // The CTE reads the pre-update value from the same snapshot as the
    // UPDATE, so before/after are captured in one atomic statement.
    const rows = await sql`
      WITH prev AS (
        SELECT COALESCE(shop_stock, 0) AS before_qty FROM inventory WHERE sku = ${sku}
      )
      UPDATE inventory
      SET shop_stock = GREATEST(0, COALESCE(shop_stock, 0) + ${delta})
      WHERE sku = ${sku}
      RETURNING
        (SELECT before_qty FROM prev)  AS before_qty,
        COALESCE(shop_stock, 0)        AS shop_stock
    ` as Array<{ before_qty: number; shop_stock: number }>;

    if (rows.length === 0) return NextResponse.json({ error: 'SKU not found' }, { status: 404 });

    const before = rows[0].before_qty;
    const after = rows[0].shop_stock;
    // Clamping at zero means the applied delta can be smaller than requested.
    const applied = after - before;

    await sql`
      INSERT INTO stock_adjustments (sku, delta, before_qty, after_qty, reason, adjusted_by)
      VALUES (${sku}, ${applied}, ${before}, ${after}, ${reason}, ${actor})
    `;
    await queueSheetWrite([sku], 'depo-edit', actor);

    return NextResponse.json({
      success: true,
      sku,
      shop_stock: after,
      requested: delta,
      applied,
      clamped: applied !== delta,
      workbook: await syncWorkbookAfterStockChange(`adjust ${sku}`, actor),
    });
  }

  if (hasSet) {
    const value = Number(body.shop_stock);
    if (!Number.isInteger(value) || value < 0 || value > 1_000_000) {
      return NextResponse.json({ error: 'shop_stock must be an integer >= 0' }, { status: 400 });
    }

    const rows = await sql`
      WITH prev AS (
        SELECT COALESCE(shop_stock, 0) AS before_qty FROM inventory WHERE sku = ${sku}
      )
      UPDATE inventory
      SET shop_stock = ${value}
      WHERE sku = ${sku}
      RETURNING
        (SELECT before_qty FROM prev)  AS before_qty,
        COALESCE(shop_stock, 0)        AS shop_stock
    ` as Array<{ before_qty: number; shop_stock: number }>;

    if (rows.length === 0) return NextResponse.json({ error: 'SKU not found' }, { status: 404 });

    const before = rows[0].before_qty;
    await sql`
      INSERT INTO stock_adjustments (sku, delta, before_qty, after_qty, reason, adjusted_by)
      VALUES (${sku}, ${value - before}, ${before}, ${value}, ${reason ?? 'set exact'}, ${actor})
    `;
    await queueSheetWrite([sku], 'depo-edit', actor);

    return NextResponse.json({
      success: true,
      sku,
      shop_stock: value,
      applied: value - before,
      workbook: await syncWorkbookAfterStockChange(`set ${sku}`, actor),
    });
  }

  return NextResponse.json({ error: 'Nothing to update' }, { status: 400 });
}

const LOCATION = { amazon: 'FBA', shopify: 'Shopify', ebay: 'eBay' } as const;

type IdentityRow = { sku: string; fnsku: string | null; asin: string | null; amazon_status: string | null };
type EventRow = {
  id: string; at: string | Date; source: string; reason: string | null; by: string | null;
  channel: keyof typeof LOCATION | null; before_qty: number; after_qty: number; ok: boolean;
};

function adjustmentKind(source: string, reason: string | null): SkuEventKind {
  if (source === 'receipt') return 'delivery';
  if (source === 'outbound') return 'transfer';
  if (source === 'sale') return 'sale';
  return reason === 'Undo' ? 'undo' : 'manual';
}

function adjustmentLabel(kind: SkuEventKind, reason: string | null): string {
  switch (kind) {
    case 'delivery': return reason || 'Delivery received';
    case 'transfer': return reason || 'Sent to a channel warehouse';
    case 'sale': return reason || 'Shop sales';
    case 'undo': return 'Undo';
    default: return reason && reason !== 'set exact' ? `DEPO edit · ${reason}` : 'DEPO edit';
  }
}

/**
 * GET /api/inventory/:sku — what the SKU drawer shows beyond the table row:
 * Amazon identifiers and the last 15 times this SKU's stock moved, from DEPO
 * edits, deliveries, transfers and channel syncs alike.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ sku: string }> }
) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  await ensureSchema();
  const { sku } = await params;
  const sql = getDb();

  const [item, rows] = await Promise.all([
    sql`
      SELECT sku, NULLIF(btrim(fnsku), '') AS fnsku, NULLIF(btrim(asin), '') AS asin, amazon_status
      FROM inventory WHERE sku = ${sku}
    `.then(r => r as IdentityRow[]),
    sql`
      SELECT * FROM (
        SELECT 'a' || a.id::text AS id, a.created_at AS at, COALESCE(a.source, 'manual') AS source,
               a.reason, a.adjusted_by AS by, NULL::text AS channel,
               a.before_qty, a.after_qty, TRUE AS ok, a.id AS seq
        FROM stock_adjustments a
        WHERE a.sku = ${sku}
        UNION ALL
        SELECT 's' || it.id::text, s.created_at, 'sync', NULL, s.triggered_by, s.channel,
               it.before_qty, it.after_qty, s.ok, it.id
        FROM sync_run_items it
        JOIN sync_runs s ON s.id = it.run_id
        WHERE it.sku = ${sku} AND s.channel = 'amazon'
      ) e
      ORDER BY e.at DESC, e.seq DESC
      LIMIT 15
    `.then(r => r as EventRow[]),
  ]);

  if (item.length === 0) return NextResponse.json({ error: 'SKU not found' }, { status: 404 });

  const events: SkuEvent[] = rows.map(r => {
    const at = r.at instanceof Date ? r.at.toISOString() : new Date(r.at).toISOString();
    if (r.source === 'sync') {
      const location = LOCATION[r.channel ?? 'amazon'] ?? 'FBA';
      return {
        id: r.id, kind: 'sync', at, by: r.by, location,
        label: `${location} sync`,
        before: r.before_qty, after: r.after_qty, delta: r.after_qty - r.before_qty, ok: r.ok,
      };
    }
    const kind = adjustmentKind(r.source, r.reason);
    return {
      id: r.id, kind, at, by: r.by, location: 'DEPO',
      label: adjustmentLabel(kind, r.reason),
      before: r.before_qty, after: r.after_qty, delta: r.after_qty - r.before_qty, ok: true,
    };
  });

  const body: SkuDetail = { ...item[0], events };
  return NextResponse.json(body);
}
