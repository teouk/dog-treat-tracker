export const dynamic = 'force-dynamic';
import { createAmazonStockHandler } from '@/lib/channel-handlers/amazon-stock';

export const maxDuration = 60;

/**
 * Amazon stock refresh behind the in-app button. Also accepts the cron's
 * `Authorization: Bearer ${CRON_SECRET}`, although the daily schedule now runs
 * /api/cron/daily, which calls this same handler.
 *
 * Runs the same code path as the cron so the two can never disagree about
 * stock levels, then reconciles the Google Sheet in the background.
 */
export const GET = createAmazonStockHandler({ sheetSync: true });
