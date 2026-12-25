import { MAX_PAGES, shopFetch, tooMany } from './error';
import { accessToken, connectShop, type OAuthShop } from './oauth';

/** Read-only access to eBay orders (Sell Fulfillment API). */
const ID = process.env.EBAY_CLIENT_ID || '';
const SECRET = process.env.EBAY_CLIENT_SECRET || '';
/** eBay's `redirect_uri` is the RuName, a handle for the callback it has on file. Not a URL. */
const RUNAME = process.env.EBAY_REDIRECT_URI || '';
const SANDBOX = (process.env.EBAY_ENVIRONMENT || 'sandbox').toLowerCase() !== 'production';
const AUTH = SANDBOX ? 'https://auth.sandbox.ebay.com' : 'https://auth.ebay.com';
const API = SANDBOX ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
const PAGE = 200;

const shop: OAuthShop = {
  key: 'ebay',
  name: 'eBay',
  // A name, not an address: it reads api.ebay.com in the sandbox too.
  scope: 'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
  request: params => fetch(`${API}/identity/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${ID}:${SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(15_000),
  }),
};

export const ebayConfigured = () => !!(ID && SECRET && RUNAME);

export const ebayConsentUrl = (state: string) =>
  `${AUTH}/oauth2/authorize?${new URLSearchParams({
    client_id: ID, redirect_uri: RUNAME, response_type: 'code', scope: shop.scope, state,
  })}`;

export const connectEbay = (code: string) => connectShop(shop, { code, redirect_uri: RUNAME });

/** Raw orders created since then, or null when eBay is not connected. */
export async function fetchEbayOrders(since: string): Promise<unknown[] | null> {
  const token = ebayConfigured() ? await accessToken(shop) : null;
  if (!token) return null;

  const orders: unknown[] = [];
  const filter = encodeURIComponent(`creationdate:[${since}..]`);
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) throw tooMany('eBay');
    const res = await shopFetch('eBay',
      `${API}/sell/fulfillment/v1/order?filter=${filter}&limit=${PAGE}&offset=${page * PAGE}`,
      { Authorization: `Bearer ${token}` });
    const got = (await res.json() as { orders?: unknown[] }).orders ?? [];
    orders.push(...got);
    if (got.length < PAGE) return orders;
  }
}
