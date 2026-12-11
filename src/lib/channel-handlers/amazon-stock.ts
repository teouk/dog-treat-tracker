import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { runFastSync, NoSkusError } from '@/lib/sync';
import { AmazonAuthError } from '@/lib/amazon';
import { syncWorkbookAfterStockChange } from '@/lib/workbook/auto-sync';
import { withSyncLog } from '@/lib/sync-log';
import { scheduleFullSheetSync, sheetSyncSkipped } from '@/lib/sheets/hooks';

/**
 * Amazon FBA stock refresh, as served by GET /api/sync (the in-app button)
 * and run by the daily cron.
 *
 * A factory because Next.js route files may only export route fields: the
 * cron route builds its own copy with `sheetSync: false`, since it writes the
 * Google Sheet itself once every channel has synced, rather than once per
 * channel.
 */
export function createAmazonStockHandler({ sheetSync }: { sheetSync: boolean }) {
  async function handle(request: NextRequest) {
    const cronSecret = process.env.CRON_SECRET;
    const isCron = !!cronSecret && request.headers.get('authorization') === `Bearer ${cronSecret}`;

    let actor: string | null = isCron ? 'cron' : null;
    if (!isCron) {
      const session = await auth();
      if (!session) return new NextResponse('Unauthorized', { status: 401 });
      actor = session.user?.email || null;
    }

    try {
      const result = await runFastSync();
      const workbook = await syncWorkbookAfterStockChange(
        isCron ? 'nightly Amazon sync' : 'Amazon fast sync',
        isCron ? 'cron' : null,
      );
      if (sheetSync && !sheetSyncSkipped(request)) scheduleFullSheetSync(isCron ? 'cron' : 'amazon-stock', actor);
      return NextResponse.json({ ...result, triggeredBy: isCron ? 'cron' : 'user', workbook });
    } catch (err) {
      if (err instanceof NoSkusError) {
        return NextResponse.json({ success: false, error: 'NO_SKUS', message: err.message }, { status: 400 });
      }
      if (err instanceof AmazonAuthError) {
        // Logged as an error so it shows in Vercel's error view, and returned
        // as a failure so the cron run is marked failed rather than green.
        console.error('[sync] Amazon credentials rejected:', err.detail);
        return NextResponse.json(
          { success: false, error: 'AMAZON_AUTH', message: err.message, detail: err.detail },
          { status: 502 }
        );
      }
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error('Sync Route Crash:', message);
      return NextResponse.json({ success: false, error: message }, { status: 500 });
    }
  }

  // Every run, from the button or the nightly cron, is recorded for History.
  return withSyncLog(
    {
      channel: 'amazon',
      kind: 'stock',
      field: 'fba_quantity',
      summarize: b => {
        const failed = Number(b.failedBatches) || 0;
        return `${Number(b.updated) || 0} FBA SKUs refreshed` + (failed ? `, ${failed} batch(es) failed` : '');
      },
    },
    handle,
  );
}
