import { after, type NextRequest } from 'next/server';
import { getSheetsConfig } from './config';
import { dbNow, enqueue } from './queue';
import { flushSheetQueue, runFullSheetSync } from './sync';

/**
 * What the stock routes call. Both run the sheet work after the response has
 * been sent (`after()`), so the person editing DEPO never waits on Google,
 * and both are no-ops while GOOGLE_SHEETS_SYNC_ENABLED is off.
 *
 * Only call these once the database change has committed.
 */

/**
 * DEPO edits and deliveries: queue the SKUs, then flush.
 *
 * The queue insert is awaited, so the edit is durably recorded as owed to the
 * sheet before the response goes out; the write itself happens afterwards.
 */
export async function queueSheetWrite(
  skus: string[],
  trigger: string,
  actor: string | null,
): Promise<void> {
  if (getSheetsConfig().status === 'off' || skus.length === 0) return;
  try {
    await enqueue(skus, trigger);
  } catch (e) {
    // The stock change stands; the next full sync will reconcile the sheet.
    console.error('[sheets] could not queue a sheet write:', e instanceof Error ? e.message : e);
    return;
  }
  after(async () => {
    const outcome = await flushSheetQueue({ trigger, actor });
    if (outcome.status === 'failed') console.error(`[sheets] ${trigger} write failed:`, outcome.error);
  });
}

/** Channel syncs: reconcile the whole sheet once the sync has finished. */
export function scheduleFullSheetSync(trigger: string, actor: string | null): void {
  if (getSheetsConfig().status === 'off') return;
  after(async () => {
    try {
      // Taken from the database clock after the response, i.e. after the
      // sync's writes committed: any full sync that read the database later
      // has already carried this change, and this one can stand down.
      const requestedAt = await dbNow();
      const outcome = await runFullSheetSync({ trigger, actor, coalesceAfter: requestedAt });
      if (outcome.status === 'failed') console.error(`[sheets] ${trigger} sheet sync failed:`, outcome.error);
    } catch (e) {
      console.error('[sheets] scheduled sheet sync crashed:', e instanceof Error ? e.message : e);
    }
  });
}

/**
 * `?sheet=skip` on a channel sync route: the caller ("Sync all" in the app)
 * runs one full sheet sync itself after every channel has finished, so the
 * per-channel background sync would only write the same cells again.
 * Without the flag the routes behave exactly as before.
 */
export function sheetSyncSkipped(request: NextRequest): boolean {
  return request.nextUrl.searchParams.get('sheet') === 'skip';
}
