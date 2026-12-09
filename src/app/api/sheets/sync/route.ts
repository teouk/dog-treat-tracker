export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { requestActor } from '@/lib/sync-log';
import { planSheetSync, runFullSheetSync } from '@/lib/sheets/sync';
import { SheetsConfigError } from '@/lib/sheets/config';

export const maxDuration = 60;

/**
 * GET  — dry run: the resolved layout, every match decision and every cell a
 *        full sync would change, without writing or taking the lease.
 * POST — full reconciliation now (the "Sync" button on the Google Sheet
 *        segment), awaited so the caller sees the outcome.
 *
 * Both accept a signed-in user or the cron bearer token.
 */
export async function GET(request: NextRequest) {
  const actor = await requestActor(request);
  if (actor === undefined) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const plan = await planSheetSync();
    return NextResponse.json({ dryRun: true, ...plan });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const status = e instanceof SheetsConfigError ? 409 : 502;
    return NextResponse.json({ dryRun: true, error: message }, { status });
  }
}

export async function POST(request: NextRequest) {
  const actor = await requestActor(request);
  if (actor === undefined) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const outcome = await runFullSheetSync({ trigger: actor === 'cron' ? 'cron' : 'manual', actor });

  switch (outcome.status) {
    case 'synced':
      return NextResponse.json(outcome);
    case 'disabled':
      return NextResponse.json({ ...outcome, error: 'Google Sheets sync is turned off' }, { status: 409 });
    case 'failed':
      return NextResponse.json({ ...outcome }, { status: 502 });
    default:
      // queued or skipped: accepted, will happen or already happened.
      return NextResponse.json(outcome, { status: 202 });
  }
}
