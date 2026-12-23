export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { createAmazonStockHandler } from '@/lib/channel-handlers/amazon-stock';
import { runFullSheetSync, type SheetSyncOutcome } from '@/lib/sheets/sync';

export const maxDuration = 60;

// The same handler the button uses, so History records these runs exactly as
// before ("Nightly Amazon stock sync"). Built without their own background
// sheet sync: this route writes the sheet once, after Amazon.
const amazonStock = createAmazonStockHandler({ sheetSync: false });

type Step = { ok: boolean; status: number; elapsedMs: number; summary: Record<string, unknown> };

async function runStep(fn: () => Promise<Response>, pick: string[]): Promise<Step> {
  // Timed per step: both steps share this route's time limit, so the log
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
 * The 08:00 job (vercel.json): Amazon FBA stock, then one full Google
 * Sheets reconciliation that sees the result.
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

  const sheetStarted = Date.now();
  const sheet: SheetSyncOutcome = await runFullSheetSync({ trigger: 'cron', actor: 'cron' });
  const sheetMs = Date.now() - sheetStarted;

  const failed =
    !amazon.ok || sheet.status === 'failed';
  const timings = { amazon: amazon.elapsedMs, sheet: sheetMs };
  if (failed) {
    console.error('[cron/daily] a step failed:', JSON.stringify({
      amazon: amazon.ok, sheet: sheet.status,
    }));
  }
  console.log('[cron/daily] step timings (ms):', JSON.stringify(timings));

  return NextResponse.json(
    { ok: !failed, amazon, sheet, timings, elapsedMs: Date.now() - started },
    { status: failed ? 502 : 200 },
  );
}
