import { NextResponse, type NextRequest } from 'next/server';
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';
import { getEbayAccessToken, fetchActiveListings, isEbayConnected, EBAY_ENVIRONMENT } from '@/lib/ebay';
import { buildSkuIndex, suggestMatch, type SkuCandidate } from '@/lib/ebay-match';
import { syncWorkbookAfterStockChange } from '@/lib/workbook/auto-sync';
import { requestActor, withSyncLog } from '@/lib/sync-log';
import { scheduleFullSheetSync, sheetSyncSkipped } from '@/lib/sheets/hooks';

/**
 * Pull eBay quantities into `ebay_quantity`.
 *
 * eBay stock is displayed, never added to a product's total — like Shopify it
 * is a shop-front figure for units fulfilled out of the same physical shelf.
 *
 * Listings whose custom label does not match a known SKU are reported rather
 * than guessed at, with a suggested SKU where the names overlap enough to be
 * worth checking. That report is what drives relabelling the listings in eBay,
 * after which they match exactly and need no special handling.
 */
async function handle(request: NextRequest, sheetSync: boolean) {
  // The signed-in user, or 'cron' for the daily job's bearer token.
  const actor = await requestActor(request);
  if (actor === undefined) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  await ensureSchema();

  if (!(await isEbayConnected())) {
    return NextResponse.json(
      { success: false, error: 'NOT_CONNECTED', message: 'eBay is not authorised yet.' },
      { status: 400 }
    );
  }

  const started = Date.now();
  const sql = getDb();

  try {
    const token = await getEbayAccessToken();
    const listings = await fetchActiveListings(token);

    const rows = await sql`
      SELECT sku, product_name, variant_label FROM inventory
    ` as Array<{ sku: string; product_name: string | null; variant_label: string | null }>;

    const index = buildSkuIndex(rows.map(r => r.sku));
    const candidates: SkuCandidate[] = rows.map(r => ({
      sku: r.sku,
      productName: r.product_name,
      variantLabel: r.variant_label,
    }));

    // One SKU genuinely can appear on several listings, and eBay treats each
    // as an independent stock pool it will sell from — so the sum is what eBay
    // is prepared to ship. That is also an overselling exposure when the same
    // physical stock is listed twice, so the listings behind each SKU are
    // tracked and reported rather than quietly added up.
    const quantities = new Map<string, number>();
    const listingsPerSku = new Map<string, Array<{ itemId: string; quantity: number }>>();
    const unmatched: Array<{
      itemId: string;
      title: string;
      variation: string;
      ebaySku: string;
      quantity: number;
      suggestedSku: string | null;
      confidence: number | null;
    }> = [];

    for (const listing of listings) {
      const dbSku = listing.sku ? index.get(listing.sku.trim().toUpperCase()) : undefined;
      if (dbSku) {
        quantities.set(dbSku, (quantities.get(dbSku) || 0) + listing.quantityAvailable);
        const seen = listingsPerSku.get(dbSku);
        const entry = { itemId: listing.itemId, quantity: listing.quantityAvailable };
        if (seen) seen.push(entry);
        else listingsPerSku.set(dbSku, [entry]);
        continue;
      }
      const suggestion = suggestMatch(listing, candidates);
      unmatched.push({
        itemId: listing.itemId,
        title: listing.title,
        variation: listing.variationLabel,
        ebaySku: listing.sku,
        quantity: listing.quantityAvailable,
        suggestedSku: suggestion?.sku ?? null,
        confidence: suggestion?.score ?? null,
      });
    }

    const syncedAt = new Date().toISOString();
    const entries = [...quantities.entries()];
    const BATCH = 20;
    for (let i = 0; i < entries.length; i += BATCH) {
      const slice = entries.slice(i, i + BATCH);
      await Promise.all(slice.map(([sku, qty]) => sql`
        UPDATE inventory
        SET ebay_quantity      = ${qty},
            on_ebay            = TRUE,
            ebay_synced_at     = ${syncedAt},
            ebay_listing_count = ${listingsPerSku.get(sku)?.length ?? 1}
        WHERE sku = ${sku}
      `));
    }

    // A SKU that used to be on eBay but no longer appears has sold out or been
    // ended; leaving a stale figure on screen would be worse than zeroing it.
    const matchedSkus = entries.map(([sku]) => sku);
    let cleared = 0;
    if (matchedSkus.length > 0) {
      const result = await sql`
        UPDATE inventory
        SET ebay_quantity = 0, ebay_listing_count = 0, ebay_synced_at = ${syncedAt}
        WHERE on_ebay = TRUE AND sku <> ALL(${matchedSkus}) AND ebay_quantity <> 0
        RETURNING sku
      ` as Array<{ sku: string }>;
      cleared = result.length;
    }

    // Reported so a drifted pair like [5, 49] cannot pass as a normal 54.
    const duplicates = [...listingsPerSku.entries()]
      .filter(([, rows]) => rows.length > 1)
      .map(([sku, rows]) => ({
        sku,
        listingCount: rows.length,
        quantities: rows.map(r => r.quantity),
        itemIds: rows.map(r => r.itemId),
        total: rows.reduce((sum, r) => sum + r.quantity, 0),
        /** Equal quantities suggest a mirrored listing; unequal means drift. */
        quantitiesAgree: rows.every(r => r.quantity === rows[0].quantity),
      }))
      .sort((a, b) => b.total - a.total);

    // eBay feeds no sheet column, but a full pass after any channel sync
    // keeps the sheet and its audit tab reconciled with the database.
    if (sheetSync && !sheetSyncSkipped(request)) scheduleFullSheetSync(actor === 'cron' ? 'cron' : 'ebay', actor);

    return NextResponse.json({
      success: true,
      environment: EBAY_ENVIRONMENT,
      listingsReturned: listings.length,
      matched: entries.length,
      duplicateCount: duplicates.length,
      duplicates,
      unmatchedCount: unmatched.length,
      clearedStale: cleared,
      // Capped: this is a review aid, not a data export.
      unmatched: unmatched.slice(0, 100),
      workbook: await syncWorkbookAfterStockChange(actor === 'cron' ? 'nightly eBay sync' : 'eBay sync', actor),
      syncedAt,
      elapsedMs: Date.now() - started,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Unknown error';
    console.error('[ebay] sync failed:', message);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

/**
 * eBay stock sync, served by GET /api/sync/ebay (the in-app button) and run
 * by the daily cron.
 *
 * A factory because Next.js route files may only export route fields: the
 * cron route builds its own copy with `sheetSync: false`, since it writes the
 * Google Sheet itself once every channel has synced.
 */
export function createEbayHandler({ sheetSync }: { sheetSync: boolean }) {
  return withSyncLog(
    {
      channel: 'ebay',
      kind: 'stock',
      field: 'ebay_quantity',
      summarize: b => {
        const bits = [`${Number(b.matched) || 0} SKUs matched from ${Number(b.listingsReturned) || 0} listings`];
        if (b.unmatchedCount) bits.push(`${b.unmatchedCount} unmatched`);
        if (b.duplicateCount) bits.push(`${b.duplicateCount} SKUs on more than one listing`);
        return bits.join(', ');
      },
    },
    (request: NextRequest) => handle(request, sheetSync),
  );
}
