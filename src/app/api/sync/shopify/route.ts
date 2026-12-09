import { createShopifyHandler } from '@/lib/channel-handlers/shopify';

export const maxDuration = 60;

/**
 * Shopify stock sync behind the in-app button; the daily cron runs the same
 * handler from /api/cron/daily. Reconciles the Google Sheet in the background.
 */
export const GET = createShopifyHandler({ sheetSync: true });
