import { createHash, randomBytes } from 'node:crypto';
import { MAX_PAGES, ShopError, shopFetch, tooMany } from './error';
import { accessToken, connectShop, type OAuthShop } from './oauth';

/** Read-only access to Etsy orders ("receipts", Open API v3). */
const KEYSTRING = process.env.ETSY_KEYSTRING || '';
const SECRET = process.env.ETSY_SHARED_SECRET || '';
const API = 'https://openapi.etsy.com/v3';
const PAGE = 100;

const shop: OAuthShop = {
  key: 'etsy',
  name: 'Etsy',
  // shops_r only finds the shop's own ID; transactions_r reads its orders.
  scope: 'shops_r transactions_r',
  request: params => fetch(`${API}/public/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: KEYSTRING, ...params }).toString(),
    signal: AbortSignal.timeout(15_000),
  }),
};

export const etsyConfigured = () => !!(KEYSTRING && SECRET);

/** Etsy requires PKCE: it sees the hash now and the verifier at the exchange. */
export const newVerifier = () => randomBytes(48).toString('base64url');

export const etsyConsentUrl = (state: string, verifier: string, redirectUri: string) =>
  `https://www.etsy.com/oauth/connect?${new URLSearchParams({
    response_type: 'code', client_id: KEYSTRING, redirect_uri: redirectUri, scope: shop.scope, state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })}`;

export const connectEtsy = (code: string, verifier: string, redirectUri: string) =>
  connectShop(shop, { code, code_verifier: verifier, redirect_uri: redirectUri });

/** Raw receipts created since then, or null when Etsy is not connected. */
export async function fetchEtsyOrders(since: string): Promise<unknown[] | null> {
  const token = etsyConfigured() ? await accessToken(shop) : null;
  if (!token) return null;
  const headers = { 'x-api-key': `${KEYSTRING}:${SECRET}`, Authorization: `Bearer ${token}` };

  const me = await (await shopFetch('Etsy', `${API}/application/users/me`, headers)).json() as { shop_id?: number };
  if (!me.shop_id) throw new ShopError('This Etsy account has no shop. Connect the account that sells.', true);

  const orders: unknown[] = [];
  const min = Math.floor(new Date(since).getTime() / 1000);
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) throw tooMany('Etsy');
    const res = await shopFetch('Etsy',
      `${API}/application/shops/${me.shop_id}/receipts?min_created=${min}&was_paid=true&was_canceled=false` +
      `&sort_on=created&sort_order=asc&limit=${PAGE}&offset=${page * PAGE}`, headers);
    const got = (await res.json() as { results?: unknown[] }).results ?? [];
    orders.push(...got);
    if (got.length < PAGE) return orders;
  }
}
