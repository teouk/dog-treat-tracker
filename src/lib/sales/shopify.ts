import { getDb } from '@/lib/db';

/**
 * Read-only access to Shopify orders. Stock levels are deliberately not read:
 * they were removed from the app because they do not describe packs on a shelf.
 */
const STORE = process.env.SHOPIFY_STORE || '';
// Shopify serves its oldest supported version once this one is retired.
const API_VERSION = '2024-10';
const MAX_PAGES = 20;

/** No customer, address or payment fields are ever requested. */
const FIELDS = 'id,name,created_at,cancelled_at,financial_status,test,line_items';

export class ShopifyError extends Error {}

export async function getShopifyToken(): Promise<string | null> {
  const sql = getDb();
  const rows = await sql`SELECT value FROM settings WHERE key = 'shopify_access_token'` as Array<{ value: string }>;
  return (STORE && rows[0]?.value) || null;
}

export async function fetchShopifyOrders(token: string, since: string): Promise<unknown[]> {
  const orders: unknown[] = [];
  let url: string | null =
    `https://${STORE}/admin/api/${API_VERSION}/orders.json?status=any&limit=250` +
    `&created_at_min=${encodeURIComponent(since)}&fields=${FIELDS}`;

  for (let page = 0; url; page++) {
    // A partial list would look complete, so give up loudly instead.
    if (page >= MAX_PAGES) throw new ShopifyError('Too many Shopify orders to read at once.');
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { 'X-Shopify-Access-Token': token },
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ShopifyError('Shopify did not answer. Try again in a minute.');
    }
    if (!res.ok) {
      console.error(`[sales] Shopify orders ${res.status}:`, (await res.text()).slice(0, 300));
      throw new ShopifyError(
        res.status === 401 || res.status === 403
          ? 'Shopify refused to share its orders. The app needs permission to read orders.'
          : res.status === 429
            ? 'Shopify is busy. Try again in a minute.'
            : `Shopify returned an error (${res.status}).`,
      );
    }
    const data = await res.json() as { orders?: unknown[] };
    orders.push(...(data.orders ?? []));

    const next: string | undefined = res.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    // The token goes only to our own store.
    url = next && new URL(next).host === STORE ? next : null;
  }
  return orders;
}
