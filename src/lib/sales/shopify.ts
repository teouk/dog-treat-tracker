import { MAX_PAGES, shopFetch, tooMany } from './error';
import { readSettings } from './settings';

/**
 * Read-only access to Shopify orders. Stock levels are deliberately not read:
 * they were removed from the app because they do not describe packs on a shelf.
 */
const STORE = process.env.SHOPIFY_STORE || '';
// Shopify serves its oldest supported version once this one is retired.
const API_VERSION = '2024-10';

/** No customer, address or payment fields are ever requested. */
const FIELDS = 'id,name,created_at,cancelled_at,financial_status,test,line_items';

export const shopifyConfigured = () => !!STORE;

/** Raw orders created since then, or null when Shopify is not connected. */
export async function fetchShopifyOrders(since: string): Promise<unknown[] | null> {
  const token = STORE && (await readSettings('shopify_access_token')).shopify_access_token;
  if (!token) return null;

  const orders: unknown[] = [];
  let url: string | null =
    `https://${STORE}/admin/api/${API_VERSION}/orders.json?status=any&limit=250` +
    `&created_at_min=${encodeURIComponent(since)}&fields=${FIELDS}`;

  for (let page = 0; url; page++) {
    if (page >= MAX_PAGES) throw tooMany('Shopify');
    const res: Response = await shopFetch('Shopify', url, { 'X-Shopify-Access-Token': token });
    orders.push(...((await res.json() as { orders?: unknown[] }).orders ?? []));
    const next: string | undefined = res.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    // The token goes only to our own store.
    url = next && new URL(next).host === STORE ? next : null;
  }
  return orders;
}
