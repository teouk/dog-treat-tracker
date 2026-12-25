import { ShopError } from './error';
import { readSettings, writeSettings } from './settings';

/**
 * Token storage shared by eBay and Etsy: a long-lived refresh token, and a
 * short-lived access token renewed when it is close to running out.
 */
export type OAuthShop = {
  key: 'ebay' | 'etsy';
  name: string;
  /** Without this scope the stored token cannot read orders. */
  scope: string;
  request: (params: Record<string, string>) => Promise<Response>;
};

type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number };

const keysOf = (shop: OAuthShop) => ({
  refresh: `${shop.key}_refresh_token`,
  access: `${shop.key}_access_token`,
  expires: `${shop.key}_access_expires_at`,
  scope: `${shop.key}_scope`,
});

async function requestToken(shop: OAuthShop, params: Record<string, string>): Promise<TokenReply> {
  let res: Response;
  try {
    res = await shop.request(params);
  } catch {
    throw new ShopError(`${shop.name} did not answer. Try again in a minute.`);
  }
  const body = await res.json().catch(() => ({})) as TokenReply & { error?: string; error_description?: string };
  if (!res.ok || !body.access_token) {
    // The reason, never the reply itself: a reply can carry tokens.
    console.error(`[sales] ${shop.name} token ${res.status}:`, body.error, body.error_description);
    if (res.status >= 500 || res.status === 429) throw new ShopError(`${shop.name} is not responding. Try again in a minute.`);
    throw new ShopError(`${shop.name} access has ended. Connect it again.`, true);
  }
  return body;
}

async function save(shop: OAuthShop, reply: TokenReply): Promise<string> {
  const k = keysOf(shop);
  await writeSettings({
    [k.access]: reply.access_token!,
    [k.expires]: String(Date.now() + (reply.expires_in ?? 3600) * 1000),
    // Etsy issues a new refresh token each time; eBay keeps the first one.
    ...(reply.refresh_token ? { [k.refresh]: reply.refresh_token } : {}),
  });
  return reply.access_token!;
}

export async function connectShop(shop: OAuthShop, params: Record<string, string>): Promise<void> {
  const reply = await requestToken(shop, { grant_type: 'authorization_code', ...params });
  if (!reply.refresh_token) throw new ShopError(`${shop.name} did not give lasting access.`);
  await save(shop, reply);
  await writeSettings({ [keysOf(shop).scope]: shop.scope });
}

/** A usable access token, or null when the shop was never connected for orders. */
export async function accessToken(shop: OAuthShop): Promise<string | null> {
  const k = keysOf(shop);
  const stored = await readSettings(k.refresh, k.access, k.expires, k.scope);
  // The eBay token left from the old stock sync cannot read orders.
  if (!stored[k.refresh] || stored[k.scope] !== shop.scope) return null;
  if (stored[k.access] && Date.now() < Number(stored[k.expires]) - 5 * 60_000) return stored[k.access]!;

  try {
    return await save(shop, await requestToken(shop, { grant_type: 'refresh_token', refresh_token: stored[k.refresh]! }));
  } catch (e) {
    // Another request may have renewed it first and used up our refresh token.
    const now = await readSettings(k.access, k.expires);
    if (now[k.access] && now[k.access] !== stored[k.access] && Date.now() < Number(now[k.expires])) return now[k.access]!;
    throw e;
  }
}
