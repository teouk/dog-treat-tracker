export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { createAmazonStockHandler } from '@/lib/channel-handlers/amazon-stock';
import { createShopifyHandler } from '@/lib/channel-handlers/shopify';
import { createEbayHandler } from '@/lib/channel-handlers/ebay';
import { runFullSheetSync, type SheetSyncOutcome } from '@/lib/sheets/sync';

export const maxDuration = 60;

// The same handlers the buttons use, so History records these runs exactly as
// before ("Nightly Amazon stock sync"). Built without their own background
// sheet sync: this route writes the sheet once, after every channel.
const amazonStock = createAmazonStockHandler({ sheetSync: false });
const shopify = createShopifyHandler({ sheetSync: false });
const ebay = createEbayHandler({ sheetSync: false });

type Step = { ok: boolean; skipped?: boolean; status: number; elapsedMs: number; summary: Record<string, unknown> };

async function runStep(fn: () => Promise<Response>, pick: string[]): Promise<Step> {
  // Timed per step: four steps share this route's time limit, so the log
  // should say which one is slow before the limit is ever reached.
  const started = Date.now();
  try {
    const res = await fn();
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const summary: Record<string, unknown> = {};
    for (const key of [...pick, 'error', 'message']) if (body[key] !== undefined) summary[key] = body[key];
    return { ok: res.ok, status: res.status, elapsedMs: Date.now() - started, summary };
  } catch (e) {
    return {
      ok: false, status: 500, elapsedMs: Date.now() - started,
      summary: { error: e instanceof Error ? e.message : String(e) },
    };
  }
}

/**
 * The 08:00 job (vercel.json): Amazon FBA stock, then Shopify, then eBay, then
 * one full Google Sheets reconciliation that sees all three.
 *
 * A failing step does not stop the later ones — the sheet should still carry
 * whatever the database now holds — but any failure turns the whole response
 * into a 502, so the run shows as failed in Vercel.
 */
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const started = Date.now();
  const amazon = await runStep(() => amazonStock(request), ['updated', 'failedBatches']);

  const shop = await runStep(() => shopify(request), ['upserted', 'grouped', 'unitsDeducted']);
  // Not connected is a setup state, not a failed sync.
  if (!shop.ok && shop.summary.error === 'Shopify not connected') shop.skipped = true;

  const ebayStep = await runStep(() => ebay(request), ['matched', 'listingsReturned', 'unmatchedCount']);
  if (!ebayStep.ok && ebayStep.summary.error === 'NOT_CONNECTED') ebayStep.skipped = true;

  const sheetStarted = Date.now();
  const sheet: SheetSyncOutcome = await runFullSheetSync({ trigger: 'cron', actor: 'cron' });
  const sheetMs = Date.now() - sheetStarted;

  const failed =
    !amazon.ok || (!shop.ok && !shop.skipped) || (!ebayStep.ok && !ebayStep.skipped) || sheet.status === 'failed';
  const timings = { amazon: amazon.elapsedMs, shopify: shop.elapsedMs, ebay: ebayStep.elapsedMs, sheet: sheetMs };
  if (failed) {
    console.error('[cron/daily] a step failed:', JSON.stringify({
      amazon: amazon.ok, shopify: shop.ok || shop.skipped, ebay: ebayStep.ok || ebayStep.skipped, sheet: sheet.status,
    }));
  }
  console.log('[cron/daily] step timings (ms):', JSON.stringify(timings));

  return NextResponse.json(
    { ok: !failed, amazon, shopify: shop, ebay: ebayStep, sheet, timings, elapsedMs: Date.now() - started },
    { status: failed ? 502 : 200 },
  );
}
