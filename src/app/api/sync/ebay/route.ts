export const dynamic = 'force-dynamic';
import { createEbayHandler } from '@/lib/channel-handlers/ebay';

export const maxDuration = 60;

/**
 * eBay stock sync behind the in-app button; the daily cron runs the same
 * handler from /api/cron/daily. Reconciles the Google Sheet in the background.
 */
export const GET = createEbayHandler({ sheetSync: true });
