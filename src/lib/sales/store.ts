import { getDb } from '@/lib/db';
import { fetchEbayOrders, ebayConfigured } from './ebay';
import { fetchEtsyOrders, etsyConfigured } from './etsy';
import { ShopError } from './error';
import { fetchShopifyOrders, shopifyConfigured } from './shopify';
import {
  CHANNELS, describeOrders, groupSales, linesFromEbay, linesFromEtsy, linesFromShopify,
  type Channel, type SaleLine, type SalesResponse, type ShopStatus, type StockRow,
} from './plan';

const DAY = 86_400_000;
/** Shopify only shares the last 60 days of orders. */
const WINDOW_DAYS = 59;

const SHOPS: Record<Channel, {
  configured: () => boolean;
  fetch: (since: string) => Promise<unknown[] | null>;
  lines: (orders: unknown[]) => SaleLine[];
}> = {
  shopify: { configured: shopifyConfigured, fetch: fetchShopifyOrders, lines: linesFromShopify },
  ebay: { configured: ebayConfigured, fetch: fetchEbayOrders, lines: linesFromEbay },
  etsy: { configured: etsyConfigured, fetch: fetchEtsyOrders, lines: linesFromEtsy },
};

/**
 * A shop's orders count from the moment it was connected. DEPO was kept by
 * hand before that, so older orders must never come off it.
 */
export async function salesStart(channel: Channel): Promise<string> {
  const sql = getDb();
  const key = `sales_since_${channel}`;
  await sql`
    INSERT INTO settings (key, value) VALUES (${key}, ${new Date().toISOString()})
    ON CONFLICT (key) DO NOTHING
  `;
  const rows = await sql`SELECT value FROM settings WHERE key = ${key}` as Array<{ value: string }>;
  return rows[0].value;
}

/** One shop failing must not hide the others, so its error becomes its status. */
async function readShop(channel: Channel): Promise<{ status: ShopStatus; lines: SaleLine[] }> {
  const shop = SHOPS[channel];
  if (!shop.configured()) return { status: { channel, state: 'setup' }, lines: [] };
  try {
    const now = new Date();
    const sql = getDb();
    const rows = await sql`SELECT value FROM settings WHERE key = ${`sales_since_${channel}`}` as Array<{ value: string }>;
    const start = rows[0] ? new Date(rows[0].value) : now;
    const since = new Date(Math.max(start.getTime(), now.getTime() - WINDOW_DAYS * DAY)).toISOString();
    const orders = await shop.fetch(since);
    if (!orders) return { status: { channel, state: 'connect' }, lines: [] };
    if (!rows[0]) await salesStart(channel);
    // Etsy filters by whole seconds, so hold every shop to the exact moment.
    const lines = shop.lines(orders).filter(l => !(new Date(l.orderedAt) < start));
    return { status: { channel, state: 'ok', since }, lines };
  } catch (e) {
    if (!(e instanceof ShopError)) console.error(`[sales] ${channel}:`, e);
    return {
      status: {
        channel,
        // Shopify has no connect screen here, so it can only report the problem.
        state: e instanceof ShopError && e.reconnect && channel !== 'shopify' ? 'connect' : 'error',
        error: e instanceof ShopError ? e.message : 'These orders could not be read.',
      },
      lines: [],
    };
  }
}

export type OpenSales = Omit<SalesResponse, 'last'> & { lines: Map<string, SaleLine> };

/** Every order line since the start that nobody has confirmed yet. */
export async function openSales(channels: readonly Channel[] = CHANNELS): Promise<OpenSales> {
  const sql = getDb();
  const read = await Promise.all(channels.map(readShop));
  const all = read.flatMap(r => r.lines);
  const shops = read.map(r => r.status);
  if (all.length === 0) return { shops, groups: [], unmatched: [], lines: new Map() };

  const [handled, stock] = await Promise.all([
    sql`SELECT channel || ':' || line_id AS id FROM sales_lines WHERE channel || ':' || line_id = ANY(${all.map(l => l.lineId)})`
      .then(r => r as Array<{ id: string }>),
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

  const done = new Set(handled.map(h => h.id));
  const lines = all.filter(l => !done.has(l.lineId));
  return { shops, ...groupSales(lines, stock), lines: new Map(lines.map(l => [l.lineId, l])) };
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
  const reason = describeOrders(lines);
  const channels = CHANNELS.filter(c => lines.some(l => l.channel === c)).join(',');
  const payload = JSON.stringify(lines.map(l => ({
    channel: l.channel, line_id: l.lineId.slice(l.channel.length + 1), order_id: l.orderId.slice(l.channel.length + 1), order_name: l.order, sku: l.appSku, quantity: l.quantity, ordered_at: l.orderedAt,
  })));

  try {
    const rows = await sql`
      WITH input AS (
        SELECT * FROM unnest(${deduct.map(d => d.sku)}::text[], ${deduct.map(d => d.quantity)}::int[]) AS t(sku, qty)
      ),
      recorded AS (
        INSERT INTO sales_lines (channel, line_id, order_id, order_name, sku, quantity, ordered_at, batch_id)
        SELECT x.channel, x.line_id, x.order_id, x.order_name, x.sku, x.quantity, x.ordered_at, ${id}
        FROM jsonb_to_recordset(${payload}::jsonb)
          AS x(channel text, line_id text, order_id text, order_name text, sku text, quantity int, ordered_at timestamptz)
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
        SELECT ${id}, ${channels}, ${actor}, ${orders},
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
      SELECT sku, qty, after_qty - qty, after_qty, 'Undo shop sales', ${actor}, 'sale' FROM upd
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
