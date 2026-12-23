import { createHash } from 'node:crypto';
import { getDb } from '@/lib/db';

type Sql = ReturnType<typeof getDb>;

/**
 * The whole schema for inventory, product grouping, the audit trails and the
 * sheet sync, as idempotent statements in the order they must run.
 */
const SCHEMA: string[] = [
  // --- base tables ---
  // Previously assumed to exist, so a deploy against an empty database
  // failed on the first ALTER TABLE.
  `
    CREATE TABLE IF NOT EXISTS inventory (
      sku              TEXT PRIMARY KEY,
      product_name     TEXT,
      fba_quantity     INTEGER DEFAULT 0,
      fbm_quantity     INTEGER DEFAULT 0,
      shop_stock       INTEGER DEFAULT 0,
      shopify_quantity INTEGER DEFAULT 0,
      last_sync_at     TIMESTAMPTZ
    )
  `,
  `
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    )
  `,

  // --- channel membership (previously ensureChannelColumns) ---
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS on_amazon BOOLEAN DEFAULT TRUE`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS on_shopify BOOLEAN DEFAULT FALSE`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS shopify_synced_at TIMESTAMPTZ`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS fulfillment_channel TEXT`,

  // --- eBay channel ---
  // Mirrors the Shopify columns. Like Shopify, an eBay quantity is a
  // shop-front figure for stock fulfilled out of the same physical shop
  // stock, so it is displayed but never added into a stock total.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS ebay_quantity INTEGER DEFAULT 0`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS on_ebay BOOLEAN DEFAULT FALSE`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS ebay_synced_at TIMESTAMPTZ`,
  // How many separate eBay listings carry this SKU. Above one, the quantity
  // is a sum across listings that eBay treats as independent stock pools, so
  // it can sell all of them — an overselling exposure worth showing.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS ebay_listing_count INTEGER DEFAULT 0`,

  // --- the shop's own catalogue ---
  // Names and variants as the business records them, imported from the master
  // workbook. Held separately from `product_name` so a channel sync can never
  // overwrite them: Amazon and Shopify both write `product_name`, and their
  // titles are marketing copy that disagrees with the shop's own naming.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS shop_name TEXT`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS shop_variant TEXT`,

  // --- variant grouping ---
  // asin/parent_asin come from Amazon; parent_asin is the variation family.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS asin TEXT`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS parent_asin TEXT`,
  // Shopify's own product->variant structure, captured verbatim.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS shopify_product_id TEXT`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS variant_label TEXT`,
  // Manual override — wins over both of the above, and is the only way to
  // merge an Amazon family with a Shopify product (their IDs never match).
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS group_override TEXT`,

  `CREATE INDEX IF NOT EXISTS idx_inventory_parent_asin ON inventory(parent_asin)`,
  `CREATE INDEX IF NOT EXISTS idx_inventory_shopify_product ON inventory(shopify_product_id)`,

  `
    CREATE TABLE IF NOT EXISTS product_groups (
      group_key    TEXT PRIMARY KEY,
      display_name TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    )
  `,

  // --- Amazon detail breakdown ---
  // fba_quantity stays the headline total; these record what makes it up,
  // so a comprehensive sync can be audited rather than just trusted.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS fba_fulfillable INTEGER DEFAULT 0`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS fba_inbound INTEGER DEFAULT 0`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS fba_reserved INTEGER DEFAULT 0`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS fba_unfulfillable INTEGER DEFAULT 0`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS amazon_status TEXT`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS amazon_last_full_sync_at TIMESTAMPTZ`,

  // --- manual stock adjustment audit trail ---
  `
    CREATE TABLE IF NOT EXISTS stock_adjustments (
      id          BIGSERIAL PRIMARY KEY,
      sku         TEXT NOT NULL,
      delta       INTEGER NOT NULL,
      before_qty  INTEGER NOT NULL,
      after_qty   INTEGER NOT NULL,
      reason      TEXT,
      adjusted_by TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )
  `,
  `CREATE INDEX IF NOT EXISTS idx_stock_adj_sku_time ON stock_adjustments(sku, created_at DESC)`,

  // stock_adjustments predates the receipt and outbound features; label
  // where each row came from so the history view can separate them.
  `ALTER TABLE stock_adjustments ADD COLUMN IF NOT EXISTS source TEXT DEFAULT 'manual'`,

  // --- inbound pallet deliveries ---
  // Append-only: there are no update or delete paths for these two tables.
  `
    CREATE TABLE IF NOT EXISTS bulk_receipts (
      id          BIGSERIAL PRIMARY KEY,
      reference   TEXT,
      supplier    TEXT,
      note        TEXT,
      received_by TEXT,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `,
  `
    CREATE TABLE IF NOT EXISTS bulk_receipt_items (
      id         BIGSERIAL PRIMARY KEY,
      receipt_id BIGINT  NOT NULL REFERENCES bulk_receipts(id) ON DELETE RESTRICT,
      sku        TEXT    NOT NULL,
      quantity   INTEGER NOT NULL CHECK (quantity > 0),
      before_qty INTEGER NOT NULL,
      after_qty  INTEGER NOT NULL
    )
  `,
  `CREATE INDEX IF NOT EXISTS idx_receipt_items_receipt ON bulk_receipt_items(receipt_id)`,
  `CREATE INDEX IF NOT EXISTS idx_receipt_items_sku ON bulk_receipt_items(sku)`,
  `CREATE INDEX IF NOT EXISTS idx_bulk_receipts_created ON bulk_receipts(created_at DESC)`,

  // --- outbound stock in transit to a channel's warehouse ---
  // The UNIQUE key is what makes deduction idempotent: re-syncing a shipment
  // we have already seen conflicts and is skipped, so stock is never
  // deducted twice for the same shipment line.
  `
    CREATE TABLE IF NOT EXISTS outbound_shipments (
      id           BIGSERIAL PRIMARY KEY,
      channel      TEXT NOT NULL CHECK (channel IN ('amazon','shopify')),
      external_id  TEXT NOT NULL,
      sku          TEXT NOT NULL,
      quantity     INTEGER NOT NULL,
      deducted     INTEGER NOT NULL DEFAULT 0,
      status       TEXT,
      detected_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (channel, external_id, sku)
    )
  `,
  `CREATE INDEX IF NOT EXISTS idx_outbound_detected ON outbound_shipments(detected_at DESC)`,

  // Level-based APIs report a running "incoming" total rather than discrete
  // shipments, so we deduct only the increase since the last observation.
  `
    CREATE TABLE IF NOT EXISTS channel_incoming_state (
      channel       TEXT NOT NULL,
      sku           TEXT NOT NULL,
      last_incoming INTEGER NOT NULL DEFAULT 0,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (channel, sku)
    )
  `,

  // --- channel sync log ---
  // One row per sync attempt (button or nightly cron), successful or not, so
  // the history view can show when each channel last moved and why it
  // failed. sync_run_items records the SKUs whose channel quantity changed;
  // DEPO movements from a sync are already in stock_adjustments.
  `
    CREATE TABLE IF NOT EXISTS sync_runs (
      id           BIGSERIAL PRIMARY KEY,
      channel      TEXT NOT NULL,
      kind         TEXT NOT NULL,
      ok           BOOLEAN NOT NULL,
      summary      TEXT,
      triggered_by TEXT,
      elapsed_ms   INTEGER,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `,
  `
    CREATE TABLE IF NOT EXISTS sync_run_items (
      id         BIGSERIAL PRIMARY KEY,
      run_id     BIGINT NOT NULL REFERENCES sync_runs(id) ON DELETE CASCADE,
      sku        TEXT NOT NULL,
      before_qty INTEGER NOT NULL,
      after_qty  INTEGER NOT NULL
    )
  `,
  `CREATE INDEX IF NOT EXISTS idx_sync_runs_created ON sync_runs(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sync_run_items_run ON sync_run_items(run_id)`,

  // --- shop sales taken off DEPO (docs/sales.md) ---
  // The primary key is what stops an order line being deducted twice.
  `
    CREATE TABLE IF NOT EXISTS sales_lines (
      channel    TEXT NOT NULL,
      line_id    TEXT NOT NULL,
      order_id   TEXT NOT NULL,
      order_name TEXT,
      sku        TEXT NOT NULL,
      quantity   INTEGER NOT NULL,
      ordered_at TIMESTAMPTZ,
      batch_id   TEXT NOT NULL,
      PRIMARY KEY (channel, line_id)
    )
  `,
  `CREATE INDEX IF NOT EXISTS idx_sales_lines_batch ON sales_lines(batch_id)`,
  `
    CREATE TABLE IF NOT EXISTS sales_batches (
      id           TEXT PRIMARY KEY,
      channel      TEXT NOT NULL,
      confirmed_by TEXT,
      order_count  INTEGER NOT NULL,
      items        JSONB NOT NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      undone_at    TIMESTAMPTZ,
      undone_by    TEXT
    )
  `,

  // --- Google Sheets bridge sync (docs/google-sheets-sync.md) ---
  // Amazon's fulfilment-network SKU, captured from the FBA summaries the stock
  // sync already fetches. The bridge sheet carries it beside each SKU, so it
  // is a second, independent way to identify a row.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS fnsku TEXT`,

  // Confirmed mappings from a bridge-sheet SKU to an app SKU. Nothing is
  // matched by guesswork: punctuation-only near-misses are suggested in the
  // Sync_Audit tab and only land here when someone accepts them.
  // `target_row` pins the authoritative row for a SKU the sheet lists twice,
  // so a duplicate does not freeze once its stocked row sells down to zero.
  `
    CREATE TABLE IF NOT EXISTS sheet_sku_aliases (
      sheet_sku  TEXT PRIMARY KEY,
      app_sku    TEXT NOT NULL,
      target_row INT CHECK (target_row BETWEEN 2 AND 120),
      note       TEXT,
      created_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `,
  `ALTER TABLE sheet_sku_aliases ADD COLUMN IF NOT EXISTS target_row INT`,

  // SKUs whose DEPO changed and still need writing to the sheet. Rapid edits
  // collapse onto one row per SKU; the writer reads the current value from
  // `inventory` at write time, so the queue never carries a stale figure.
  `
    CREATE TABLE IF NOT EXISTS sheet_sync_pending (
      sku       TEXT PRIMARY KEY,
      queued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      trigger   TEXT
    )
  `,
  `ALTER TABLE sheet_sync_pending ADD COLUMN IF NOT EXISTS trigger TEXT`,

  // A one-row lease that serialises every write to the sheet across
  // serverless instances. Advisory locks cannot do this: the HTTP driver
  // opens a fresh session per query, so a session lock would not outlive it.
  `
    CREATE TABLE IF NOT EXISTS sheet_sync_lock (
      id         INT PRIMARY KEY CHECK (id = 1),
      holder     TEXT,
      expires_at TIMESTAMPTZ NOT NULL
    )
  `,

  // Kept apart from sync_runs, whose readers assume a sales channel.
  `
    CREATE TABLE IF NOT EXISTS sheet_sync_runs (
      id                BIGSERIAL PRIMARY KEY,
      kind              TEXT NOT NULL,
      trigger           TEXT NOT NULL,
      triggered_by      TEXT,
      spreadsheet_id    TEXT,
      spreadsheet_title TEXT,
      ok                BOOLEAN NOT NULL,
      matched_rows      INT,
      unmatched_rows    INT,
      unlisted_skus     INT,
      rows_changed      INT,
      cells_written     INT,
      skus              TEXT[],
      error             TEXT,
      db_read_at        TIMESTAMPTZ,
      elapsed_ms        INT,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `,
  `CREATE INDEX IF NOT EXISTS idx_sheet_sync_runs_created ON sheet_sync_runs(created_at DESC)`,

  // --- warehouse and valuation details (Phase 2) ---
  // Nullable with no default, so adding them is a catalogue-only change.
  // `box_no` is the shelf box a SKU lives in ("Y33", "162"), as the bridge
  // sheet's Box No column records it. `unit_cost` is the GBP price per pack,
  // the master workbook's Paket_Fiyatı, so (DEPO + FBA) × unit_cost matches
  // GLORIOUS!J113. `low_stock_threshold` overrides the default alert of 10.
  // None of them is a stock figure, so editing them never queues a sheet write.
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS box_no TEXT`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS unit_cost NUMERIC(10,2)`,
  `ALTER TABLE inventory ADD COLUMN IF NOT EXISTS low_stock_threshold INT`,

  // The SKU detail drawer reads one SKU's sync history.
  `CREATE INDEX IF NOT EXISTS idx_sync_run_items_sku ON sync_run_items(sku)`,
];

/**
 * A fingerprint of the statements above, stored in `settings` once they have
 * been applied. It changes whenever a statement does, so adding one here is
 * all a schema change takes: the next request applies it.
 */
const SCHEMA_VERSION = createHash('sha256').update(SCHEMA.join(';')).digest('hex').slice(0, 16);

async function appliedVersion(sql: Sql): Promise<string | null> {
  try {
    const rows = (await sql`SELECT value FROM settings WHERE key = 'schema_version'`) as Array<{ value: string }>;
    return rows[0]?.value ?? null;
  } catch (e) {
    // 42P01: no such table, i.e. an empty database. Anything else is a real failure.
    if ((e as { code?: string }).code === '42P01') return null;
    throw e;
  }
}

async function applySchema(): Promise<void> {
  const sql = getDb();
  if ((await appliedVersion(sql)) === SCHEMA_VERSION) return;

  // One request and one transaction. The lock makes a second instance that
  // starts at the same moment wait its turn instead of racing the DDL.
  await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(hashtext('ensure_schema'))`,
    ...SCHEMA.map(statement => sql.query(statement)),
    sql`
      INSERT INTO settings (key, value) VALUES ('schema_version', ${SCHEMA_VERSION})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `,
  ]);
}

let ready: Promise<void> | null = null;

/**
 * Make sure the database has the schema this build expects.
 *
 * Every route calls this first, so its cost is paid by whoever opens the app
 * on a cold instance. It used to send each of the 50-odd statements as its own
 * request, one after another, on every cold start; now that is one small read,
 * and the statements only run when they have changed. Requests that arrive
 * together share the same check, and a failed check is retried by the next one.
 */
export function ensureSchema(): Promise<void> {
  ready ??= applySchema().catch(e => {
    ready = null;
    throw e;
  });
  return ready;
}
