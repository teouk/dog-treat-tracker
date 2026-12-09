import { NextRequest, NextResponse } from 'next/server';
import { gunzipSync } from 'node:zlib';
import { auth } from '@/auth';
import { syncWorkbookAfterStockChange } from '@/lib/workbook/auto-sync';
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';
import {
  getAccessToken, spJson, fetchFbaQuantities, fetchParentAsins,
  fetchInboundShipments, findRecentReport, UK_MARKETPLACE_ID,
  AmazonAuthError, AmazonApiError,
} from '@/lib/amazon';
import { deriveVariantLabel } from '@/lib/grouping';
import { applyAmazonInbound } from '@/lib/outbound';
import { withSyncLog } from '@/lib/sync-log';
import { scheduleFullSheetSync } from '@/lib/sheets/hooks';

export const maxDuration = 60;

/** Leave headroom inside Vercel's 60s ceiling to finish writes and respond. */
const BUDGET_MS = 45_000;
const FBA_CHUNK = 200;
const CATALOG_CHUNK = 100;

const LISTINGS_REPORT_TYPE = 'GET_MERCHANT_LISTINGS_ALL_DATA';

/**
 * How old a finished listings report may be and still be reused.
 *
 * Listings, ASINs and fulfilment channels change rarely; the minutes spent
 * waiting for Amazon to build a fresh report buy almost nothing. `?fresh=1`
 * forces a new one when a listing genuinely has just changed.
 */
const REPORT_MAX_AGE_MS =
  (Number(process.env.AMAZON_REPORT_MAX_AGE_MINUTES) || 360) * 60_000;

type Stage = 'report' | 'listings' | 'fba' | 'catalog' | 'inbound' | 'done';

type Counters = {
  listings: number;
  fbaUpdated: number;
  variationFamilies: number;
  inboundLines: number;
  inboundClaimed: number;
  unitsDeducted: number;
  failedBatches: number;
};

type SyncState = {
  stage: Stage;
  reportId?: string;
  documentId?: string;
  offset: number;
  counters: Counters;
};

const EMPTY: Counters = {
  listings: 0, fbaUpdated: 0, variationFamilies: 0,
  inboundLines: 0, inboundClaimed: 0, unitsDeducted: 0, failedBatches: 0,
};

function encode(state: SyncState): string {
  return Buffer.from(JSON.stringify(state)).toString('base64url');
}

function decode(token: string | null): SyncState {
  if (!token) return { stage: 'report', offset: 0, counters: { ...EMPTY } };
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));
    return {
      stage: parsed.stage ?? 'report',
      reportId: parsed.reportId,
      documentId: parsed.documentId,
      offset: Number(parsed.offset) || 0,
      counters: { ...EMPTY, ...(parsed.counters || {}) },
    };
  } catch {
    return { stage: 'report', offset: 0, counters: { ...EMPTY } };
  }
}

/**
 * Comprehensive Amazon refresh.
 *
 * Runs every source Amazon exposes rather than just FBA stock levels:
 *   report   — request the full merchant listings report
 *   listings — SKU list, status, fulfilment channel, ASIN, FBM quantity
 *   fba      — per-SKU fulfillable / inbound / reserved / unfulfillable
 *   catalog  — parent ASINs, which drive variation grouping
 *   inbound  — FBA shipments in transit, deducted from shop stock
 *
 * Completeness is prioritised over speed, which means the work does not fit
 * in one serverless invocation. Each call runs until its time budget is
 * spent and returns an opaque token; the client calls back with that token
 * until `done` is true. No state is held in memory between calls, so a
 * dropped request costs one step, not the whole sync.
 */
async function handle(request: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const started = Date.now();
  const outOfTime = () => Date.now() - started > BUDGET_MS;
  const state = decode(request.nextUrl.searchParams.get('token'));
  const actor = session.user?.email || null;

  try {
    await ensureSchema();
    const sql = getDb();
    const token = await getAccessToken();

    // --- 1. Reuse a recent listings report, or request one and wait for it.
    if (state.stage === 'report') {
      if (!state.reportId) {
        // Amazon queues report generation, so this is where the whole sync
        // used to sit for minutes. Check for one it has already built first.
        const fresh = request.nextUrl.searchParams.get('fresh') === '1';
        const recent = fresh
          ? null
          : await findRecentReport(token, LISTINGS_REPORT_TYPE, REPORT_MAX_AGE_MS);

        if (recent) {
          state.reportId = recent.reportId;
          state.documentId = recent.documentId;
          state.stage = 'listings';
          return NextResponse.json({
            done: false,
            token: encode(state),
            stage: 'listings',
            progress: `Reusing a listings report from ${recent.ageMinutes} min ago — importing listings`,
            reusedReport: true,
            reportAgeMinutes: recent.ageMinutes,
            counters: state.counters,
          });
        }

        const data = await spJson<{ reportId?: string }>('/reports/2021-06-30/reports', token, {
          method: 'POST',
          body: JSON.stringify({
            reportType: LISTINGS_REPORT_TYPE,
            marketplaceIds: [UK_MARKETPLACE_ID],
          }),
        });
        if (!data.reportId) {
          throw new AmazonApiError('Amazon accepted the report request but returned no report ID', 502);
        }
        state.reportId = data.reportId;
      }

      while (!outOfTime()) {
        await new Promise(r => setTimeout(r, 2000));
        // Checked: an unchecked error body has no processingStatus, which
        // used to read as "still preparing" until the client gave up.
        const data = await spJson<{ processingStatus?: string; reportDocumentId?: string }>(
          `/reports/2021-06-30/reports/${state.reportId}`, token
        );

        if (data.processingStatus === 'DONE') {
          state.documentId = data.reportDocumentId;
          state.stage = 'listings';
          break;
        }
        if (data.processingStatus === 'FATAL' || data.processingStatus === 'CANCELLED') {
          return NextResponse.json({ error: `Report ${data.processingStatus}` }, { status: 500 });
        }
      }

      return NextResponse.json({
        done: false,
        token: encode(state),
        stage: state.stage,
        progress: state.stage === 'listings'
          ? 'Report ready — importing listings'
          : 'Amazon is preparing the listings report',
        counters: state.counters,
      });
    }

    // --- 2. Download the report and upsert every active listing.
    if (state.stage === 'listings') {
      if (!state.documentId) {
        state.stage = 'report';
        return NextResponse.json({ done: false, token: encode(state), stage: 'report', progress: 'Restarting report', counters: state.counters });
      }

      const docData = await spJson<{ url?: string; compressionAlgorithm?: string }>(
        `/reports/2021-06-30/documents/${state.documentId}`, token
      );
      if (!docData.url) throw new AmazonApiError('Amazon returned no download link for the listings report', 502);
      const fileRes = await fetch(docData.url);
      if (!fileRes.ok) {
        throw new AmazonApiError(`Downloading the listings report failed (${fileRes.status})`, fileRes.status);
      }

      let text: string;
      if (docData.compressionAlgorithm === 'GZIP') {
        text = gunzipSync(Buffer.from(await fileRes.arrayBuffer())).toString('utf-8');
      } else {
        text = await fileRes.text();
      }

      const lines = text.replace(/\r/g, '').split('\n');
      const headers = lines[0].split('\t').map(h => h.replace(/^﻿/, ''));
      const idx = (name: string) => headers.indexOf(name);
      const skuIdx = idx('seller-sku');
      const nameIdx = idx('item-name');
      const statusIdx = idx('status');
      const channelIdx = idx('fulfillment-channel');
      const qtyIdx = idx('quantity');
      const asinIdx = idx('asin1');

      type Row = { sku: string; name: string; channel: string; qty: number; asin: string; status: string };
      const rows: Row[] = [];
      for (const line of lines.slice(1)) {
        if (!line.trim()) continue;
        const cols = line.split('\t');
        const sku = (cols[skuIdx] || '').trim();
        const status = (cols[statusIdx] || '').trim();
        if (!sku) continue;
        if (status === 'Inactive' || status === 'Closed' || status === 'Deleted') continue;
        rows.push({
          sku,
          name: (cols[nameIdx] || '').trim(),
          channel: (cols[channelIdx] || '').trim(),
          qty: parseInt(cols[qtyIdx] || '0', 10) || 0,
          asin: asinIdx >= 0 ? (cols[asinIdx] || '').trim() : '',
          status,
        });
      }

      const syncTime = new Date().toISOString();
      const BATCH = 20;
      for (let i = 0; i < rows.length; i += BATCH) {
        const slice = rows.slice(i, i + BATCH);
        await Promise.all(slice.map(r => sql`
          INSERT INTO inventory (
            sku, product_name, fbm_quantity, last_sync_at, on_amazon,
            fulfillment_channel, asin, amazon_status, variant_label
          )
          VALUES (
            ${r.sku}, ${r.name}, ${r.channel === 'DEFAULT' ? r.qty : 0}, ${syncTime}, TRUE,
            ${r.channel}, ${r.asin || null}, ${r.status}, ${deriveVariantLabel(r.name, r.sku)}
          )
          ON CONFLICT (sku) DO UPDATE SET
            product_name = CASE
              WHEN EXCLUDED.product_name IS NULL OR EXCLUDED.product_name = ''
              THEN inventory.product_name ELSE EXCLUDED.product_name END,
            fbm_quantity        = EXCLUDED.fbm_quantity,
            last_sync_at        = EXCLUDED.last_sync_at,
            on_amazon           = TRUE,
            fulfillment_channel = EXCLUDED.fulfillment_channel,
            asin                = COALESCE(EXCLUDED.asin, inventory.asin),
            amazon_status       = EXCLUDED.amazon_status,
            variant_label = CASE
              WHEN inventory.shopify_product_id IS NOT NULL THEN inventory.variant_label
              ELSE COALESCE(EXCLUDED.variant_label, inventory.variant_label) END
        `));
      }

      state.counters.listings = rows.length;
      state.stage = 'fba';
      state.offset = 0;
      return NextResponse.json({
        done: false, token: encode(state), stage: 'fba',
        progress: `Imported ${rows.length} listings — reading FBA stock`,
        counters: state.counters,
      });
    }

    // --- 3. Per-SKU FBA detail, in resumable chunks.
    if (state.stage === 'fba') {
      const all = await sql`
        SELECT sku FROM inventory
        WHERE on_amazon = TRUE
          AND (fulfillment_channel IS NULL OR fulfillment_channel LIKE 'AMAZON_%')
        ORDER BY sku
      ` as Array<{ sku: string }>;

      const slice = all.slice(state.offset, state.offset + FBA_CHUNK);
      if (slice.length > 0) {
        const { map, failedBatches } = await fetchFbaQuantities(slice.map(r => r.sku), token);
        state.counters.failedBatches += failedBatches;

        const syncTime = new Date().toISOString();
        const entries = Array.from(map.entries());
        const DB = 20;
        for (let i = 0; i < entries.length; i += DB) {
          const part = entries.slice(i, i + DB);
          await Promise.all(part.map(([skuUpper, d]) => sql`
            UPDATE inventory SET
              fba_quantity      = ${d.qty},
              fba_fulfillable   = ${d.fulfillable},
              fba_inbound       = ${d.inbound},
              fba_reserved      = ${d.reserved},
              fba_unfulfillable = ${d.unfulfillable},
              asin              = COALESCE(NULLIF(${d.asin}, ''), inventory.asin),
              fnsku             = COALESCE(NULLIF(${d.fnsku}, ''), inventory.fnsku),
              product_name = CASE
                WHEN (inventory.product_name IS NULL OR inventory.product_name = '') AND ${d.name} != ''
                THEN ${d.name} ELSE inventory.product_name END,
              last_sync_at = ${syncTime}
            WHERE UPPER(sku) = ${skuUpper}
          `));
        }
        state.counters.fbaUpdated += map.size;
      }

      state.offset += slice.length;
      const remaining = all.length - state.offset;
      if (remaining <= 0) {
        state.stage = 'catalog';
        state.offset = 0;
      }

      return NextResponse.json({
        done: false, token: encode(state), stage: state.stage,
        progress: remaining > 0
          ? `FBA stock: ${state.offset} of ${all.length} SKUs`
          : 'FBA stock done — resolving variation families',
        counters: state.counters,
      });
    }

    // --- 4. Parent ASINs, which is what groups variants together.
    if (state.stage === 'catalog') {
      const all = await sql`
        SELECT DISTINCT asin FROM inventory
        WHERE asin IS NOT NULL AND asin <> ''
        ORDER BY asin
      ` as Array<{ asin: string }>;

      const slice = all.slice(state.offset, state.offset + CATALOG_CHUNK);
      if (slice.length > 0) {
        const parents = await fetchParentAsins(slice.map(r => r.asin), token);
        const entries = Array.from(parents.entries());
        const DB = 20;
        for (let i = 0; i < entries.length; i += DB) {
          const part = entries.slice(i, i + DB);
          await Promise.all(part.map(([asin, parent]) => sql`
            UPDATE inventory SET parent_asin = ${parent} WHERE asin = ${asin}
          `));
        }
        state.counters.variationFamilies += new Set(parents.values()).size;
      }

      state.offset += slice.length;
      const remaining = all.length - state.offset;
      if (remaining <= 0) {
        state.stage = 'inbound';
        state.offset = 0;
      }

      return NextResponse.json({
        done: false, token: encode(state), stage: state.stage,
        progress: remaining > 0
          ? `Variation families: ${state.offset} of ${all.length} ASINs`
          : 'Checking stock in transit to Amazon',
        counters: state.counters,
      });
    }

    // --- 5. Stock already on its way to Amazon comes off shop stock.
    if (state.stage === 'inbound') {
      const lines = await fetchInboundShipments(token);
      const deduction = await applyAmazonInbound(lines, actor);

      state.counters.inboundLines = lines.length;
      state.counters.inboundClaimed = deduction.linesClaimed;
      state.counters.unitsDeducted = deduction.unitsDeducted;
      state.stage = 'done';

      await sql`UPDATE inventory SET amazon_last_full_sync_at = NOW() WHERE on_amazon = TRUE`;
      scheduleFullSheetSync('amazon-full', actor);

      return NextResponse.json({
        done: true,
        stage: 'done',
        progress: 'Comprehensive sync complete',
        counters: state.counters,
        skippedUnknownSkus: deduction.skippedUnknownSkus,
        workbook: await syncWorkbookAfterStockChange(
          'Amazon comprehensive sync',
          session.user?.email || null,
        ),
        elapsedMs: Date.now() - started,
      });
    }

    return NextResponse.json({ done: true, stage: 'done', counters: state.counters });
  } catch (err) {
    if (err instanceof AmazonAuthError) {
      console.error(`[sync/amazon] credentials rejected at ${state.stage}:`, err.detail);
      return NextResponse.json(
        { error: err.message, code: 'AMAZON_AUTH', detail: err.detail, stage: state.stage },
        { status: 502 }
      );
    }
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error(`[sync/amazon] failed at ${state.stage}:`, message);
    return NextResponse.json({ error: message, stage: state.stage }, { status: 500 });
  }
}

// Logged once, when the last step finishes or any step fails. Per-SKU FBA
// changes are not diffed here: the refresh spans many requests, and the
// DEPO deductions it makes are already in stock_adjustments.
export const GET = withSyncLog(
  {
    channel: 'amazon',
    kind: 'full',
    isFinal: b => b.done === true,
    summarize: b => {
      const c = (b.counters || {}) as Record<string, number>;
      const bits = [`${c.listings || 0} listings`, `${c.fbaUpdated || 0} FBA SKUs`];
      if (c.variationFamilies) bits.push(`${c.variationFamilies} variation families`);
      if (c.unitsDeducted) bits.push(`${c.unitsDeducted} units sent to Amazon deducted from DEPO`);
      return bits.join(', ');
    },
  },
  handle,
);
