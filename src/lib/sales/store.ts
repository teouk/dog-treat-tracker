import { getDb } from '@/lib/db';
import { fetchShopifyOrders } from './shopify';
import { groupSales, linesFromShopify, type SaleLine, type SalesResponse, type StockRow } from './plan';

const DAY = 86_400_000;
/** Shopify only shares the last 60 days of orders. */
const WINDOW_DAYS = 59;

/**
 * Orders count from the first time the list is opened. DEPO was counted by
 * hand before that, so older orders must never come off it.
 */
async function salesStart(): Promise<string> {
  const sql = getDb();
  await sql`
    INSERT INTO settings (key, value) VALUES ('sales_since_shopify', ${new Date().toISOString()})
    ON CONFLICT (key) DO NOTHING
  `;
  const rows = await sql`SELECT value FROM settings WHERE key = 'sales_since_shopify'` as Array<{ value: string }>;
  return rows[0].value;
}

export type OpenSales = Omit<SalesResponse, 'connected' | 'last'> & { lines: Map<string, SaleLine> };

/** Every order line since the start that nobody has confirmed yet. */
export async function openShopifySales(token: string): Promise<OpenSales> {
  const sql = getDb();
  const start = await salesStart();
  const since = new Date(Math.max(new Date(start).getTime(), Date.now() - WINDOW_DAYS * DAY)).toISOString();
  const all = linesFromShopify(await fetchShopifyOrders(token, since));

  const [handled, stock] = await Promise.all([
    sql`SELECT line_id FROM sales_lines WHERE channel = 'shopify' AND line_id = ANY(${all.map(l => l.lineId)})`
      .then(r => r as Array<{ line_id: string }>),
    sql`
      SELECT i.sku,
             COALESCE(NULLIF(btrim(i.shop_name), ''), i.product_name) AS name,
             COALESCE(NULLIF(btrim(i.shop_variant), ''), i.variant_label) AS variant,
             COALESCE(i.shop_stock, 0)::int AS depo,
             (SELECT max(a.created_at) FROM stock_adjustments a
               WHERE a.sku = i.sku AND COALESCE(a.source, 'manual') = 'manual') AS edited_at
      FROM inventory i
      WHERE upper(btrim(i.sku)) = ANY(${[...new Set(all.map(l => l.sku.toUpperCase()).filter(Boolean))]})
    `.then(r => r as StockRow[]),
  ]);

  const done = new Set(handled.map(h => h.line_id));
  const lines = all.filter(l => !done.has(l.lineId));
  return { since, ...groupSales(lines, stock), lines: new Map(lines.map(l => [l.lineId, l])) };
}

/** The most recent confirmation still in force: the one Undo applies to. */
export async function lastBatch(): Promise<SalesResponse['last']> {
  const sql = getDb();
  const rows = await sql`
    SELECT id, created_at, confirmed_by, order_count,
           COALESCE((SELECT sum((x->>'qty')::int) FROM jsonb_array_elements(items) x), 0)::int AS units
    FROM sales_batches
    WHERE undone_at IS NULL
    ORDER BY created_at DESC LIMIT 1
  ` as Array<{ id: string; created_at: string | Date; confirmed_by: string | null; order_count: number; units: number }>;
  const b = rows[0];
  return b
    ? { id: b.id, at: new Date(b.created_at).toISOString(), by: b.confirmed_by, units: b.units, orders: b.order_count }
    : null;
}

/** Someone else confirmed one of these lines first. Nothing was changed. */
export class AlreadyConfirmed extends Error {}

/**
 * Record the lines and take the packs off DEPO, in one statement: either all
 * of it happens or none. A line can only be inserted once, so two people
 * confirming the same orders cannot both deduct them.
 */
export async function confirmSales(
  lines: Array<SaleLine & { appSku: string }>,
  deduct: Array<{ sku: string; quantity: number }>,
  actor: string | null,
): Promise<{ units: number; short: string[] }> {
  const sql = getDb();
  const id = crypto.randomUUID();
  const orders = new Set(lines.map(l => l.orderId)).size;
  const reason = `Shopify · ${orders} order${orders === 1 ? '' : 's'}`;
  const payload = JSON.stringify(lines.map(l => ({
    line_id: l.lineId, order_id: l.orderId, order_name: l.order, sku: l.appSku, quantity: l.quantity, ordered_at: l.orderedAt,
  })));

  try {
    const rows = await sql`
      WITH input AS (
        SELECT * FROM unnest(${deduct.map(d => d.sku)}::text[], ${deduct.map(d => d.quantity)}::int[]) AS t(sku, qty)
      ),
      recorded AS (
        INSERT INTO sales_lines (channel, line_id, order_id, order_name, sku, quantity, ordered_at, batch_id)
        SELECT 'shopify', x.line_id, x.order_id, x.order_name, x.sku, x.quantity, x.ordered_at, ${id}
        FROM jsonb_to_recordset(${payload}::jsonb)
          AS x(line_id text, order_id text, order_name text, sku text, quantity int, ordered_at timestamptz)
        RETURNING 1
      ),
      prev AS (
        SELECT i.sku, COALESCE(i.shop_stock, 0) AS before_qty, input.qty
        FROM inventory i JOIN input ON input.sku = i.sku
        FOR UPDATE OF i
      ),
      upd AS (
        UPDATE inventory i SET shop_stock = GREATEST(0, prev.before_qty - prev.qty)
        FROM prev WHERE i.sku = prev.sku
        RETURNING i.sku, prev.before_qty, prev.qty, i.shop_stock AS after_qty
      ),
      logged AS (
        INSERT INTO stock_adjustments (sku, delta, before_qty, after_qty, reason, adjusted_by, source)
        SELECT sku, after_qty - before_qty, before_qty, after_qty, ${reason}, ${actor}, 'sale'
        FROM upd WHERE after_qty <> before_qty
        RETURNING 1
      ),
      batch AS (
        INSERT INTO sales_batches (id, channel, confirmed_by, order_count, items)
        SELECT ${id}, 'shopify', ${actor}, ${orders},
               COALESCE((SELECT jsonb_agg(jsonb_build_object('sku', sku, 'qty', before_qty - after_qty)) FROM upd), '[]'::jsonb)
        RETURNING 1
      )
      SELECT COALESCE((SELECT sum(before_qty - after_qty) FROM upd), 0)::int AS units,
             COALESCE((SELECT array_agg(sku) FROM upd WHERE before_qty < qty), '{}') AS short
    ` as Array<{ units: number; short: string[] }>;
    return rows[0];
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new AlreadyConfirmed();
    throw e;
  }
}

/** Put a confirmation's packs back and return its orders to the list. */
export async function undoSales(id: string, actor: string | null): Promise<{ undone: boolean; units: number; skus: string[] }> {
  const sql = getDb();
  const rows = await sql`
    WITH b AS (
      UPDATE sales_batches SET undone_at = NOW(), undone_by = ${actor}
      WHERE id = ${id} AND undone_at IS NULL
      RETURNING items
    ),
    back AS (
      SELECT x.sku, x.qty FROM b, jsonb_to_recordset(b.items) AS x(sku text, qty int) WHERE x.qty > 0
    ),
    upd AS (
      UPDATE inventory i SET shop_stock = COALESCE(i.shop_stock, 0) + back.qty
      FROM back WHERE i.sku = back.sku
      RETURNING i.sku, back.qty, i.shop_stock AS after_qty
    ),
    logged AS (
      INSERT INTO stock_adjustments (sku, delta, before_qty, after_qty, reason, adjusted_by, source)
      SELECT sku, qty, after_qty - qty, after_qty, 'Undo Shopify sales', ${actor}, 'sale' FROM upd
      RETURNING 1
    ),
    reopened AS (
      DELETE FROM sales_lines WHERE batch_id = ${id} AND EXISTS (SELECT 1 FROM b) RETURNING 1
    )
    SELECT (SELECT count(*) FROM b)::int AS undone,
           COALESCE((SELECT sum(qty) FROM upd), 0)::int AS units,
           COALESCE((SELECT array_agg(sku) FROM upd), '{}') AS skus
  ` as Array<{ undone: number; units: number; skus: string[] }>;
  return { undone: rows[0].undone > 0, units: rows[0].units, skus: rows[0].skus };
}
