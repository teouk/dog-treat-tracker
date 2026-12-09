import axios from 'axios';

export const SP_API_ENDPOINT = 'https://sellingpartnerapi-eu.amazon.com';
export const UK_MARKETPLACE_ID = 'A1F83G8C2ARO7P';

/** FBA inventory allows 50 sellerSkus per request at ~2 req/sec. */
const FBA_BATCH_SIZE = 50;
const FBA_THROTTLE_MS = 600;
/** Catalog Items allows 20 identifiers per request at ~2 req/sec. */
const CATALOG_BATCH_SIZE = 20;
const CATALOG_THROTTLE_MS = 600;
/** FBA Inbound: 2 requests/sec sustained, burst 30. */
const INBOUND_RATE_PER_SEC = 2;
const INBOUND_BURST = 30;
const INBOUND_CONCURRENCY = 4;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * Amazon refused our credentials, as opposed to a single request failing.
 *
 * This has to stop the sync, not be counted as a "failed batch". When the
 * app's LWA client secret expired, every FBA request came back 403, the fast
 * sync reported success with zero SKUs updated, and the nightly cron went
 * green for months while stock froze.
 */
export class AmazonAuthError extends Error {
  constructor(message: string, readonly status: number, readonly detail: string) {
    super(message);
    this.name = 'AmazonAuthError';
  }
}

/** Amazon answered, but not with what we asked for. */
export class AmazonApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'AmazonApiError';
  }
}

/** Flatten an SP-API or LWA error body into one readable line. */
export function describeAmazonError(body: string): string {
  try {
    const parsed = JSON.parse(body);
    const first = Array.isArray(parsed?.errors) ? parsed.errors[0] : null;
    if (first) {
      return [first.code, first.message, first.details].filter(Boolean).join(' — ');
    }
    if (parsed?.error) {
      return [parsed.error, parsed.error_description].filter(Boolean).join(' — ');
    }
  } catch {
    // Not JSON; fall through to the raw text.
  }
  return body.trim().substring(0, 300) || '(empty response)';
}

/**
 * Turn Amazon's wording into what to actually do about it. The raw messages
 * are accurate but say nothing about where the fix lives.
 */
export function explainAuthFailure(detail: string): string {
  if (/secret.*expired|expired.*secret/i.test(detail)) {
    return (
      "Amazon rejected the app's LWA client secret because it has expired. " +
      'In Seller Central go to Apps and Services → Develop Apps, open the app\'s ' +
      'LWA credentials and rotate the client secret, then put the new value in ' +
      'SP_API_CLIENT_SECRET on Vercel and redeploy.'
    );
  }
  if (/invalid_grant|refresh token/i.test(detail)) {
    return (
      'Amazon no longer accepts the refresh token. Re-authorise the app in ' +
      'Seller Central and put the new token in SP_API_REFRESH_TOKEN on Vercel, ' +
      'then redeploy.'
    );
  }
  if (/invalid_client/i.test(detail)) {
    return (
      'Amazon does not recognise the app credentials. Check SP_API_CLIENT_ID and ' +
      'SP_API_CLIENT_SECRET on Vercel against the app in Seller Central.'
    );
  }
  return `Amazon refused the app's credentials: ${detail}`;
}

/**
 * True when a failure is about who we are rather than what we asked for.
 *
 * Every 401 counts. A 403 is ambiguous — it is also how SP-API says the app
 * lacks a role, which the catalog and inbound stages deliberately tolerate —
 * so it only counts when Amazon names the credentials as the problem.
 */
export function isCredentialFailure(status: number, detail: string): boolean {
  if (status === 401) return true;
  if (status !== 403) return false;
  return /LWA|access token|secret|expired|revoked|signature/i.test(detail);
}

async function authErrorFrom(res: Response): Promise<AmazonAuthError> {
  invalidateAccessToken();
  const detail = describeAmazonError(await res.text());
  return new AmazonAuthError(explainAuthFailure(detail), res.status, detail);
}

/**
 * Fetch an SP-API path and return its JSON, throwing a readable error for
 * anything other than success. Retries briefly on throttling.
 *
 * The full sync used to `res.json()` every response unchecked, so a refused
 * report request surfaced only as "Failed to request report", and a refused
 * status poll looked like a report still being prepared — forever.
 */
export async function spJson<T = Record<string, unknown>>(
  path: string,
  token: string,
  init?: RequestInit
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await spFetch(path, token, init);
    if ((res.status === 429 || res.status === 503) && attempt < 4) {
      await sleep(1500 * attempt);
      continue;
    }
    if (res.ok) return (await res.json()) as T;
    if (res.status === 401 || res.status === 403) throw await authErrorFrom(res);

    const detail = describeAmazonError(await res.text());
    throw new AmazonApiError(`Amazon returned ${res.status}: ${detail}`, res.status);
  }
}

/**
 * Token bucket matching how SP-API actually meters requests: a sustained rate
 * with a burst allowance on top, rather than a flat sleep after every call.
 *
 * A fixed `await sleep(600)` per request serialises the throttle with the
 * request itself, so each one costs its own latency *plus* the full delay, and
 * the burst Amazon is happy to accept goes unused.
 */
export class RateLimiter {
  private tokens: number;
  private lastRefill = Date.now();

  constructor(private readonly ratePerSec: number, private readonly burst: number) {
    this.tokens = burst;
  }

  async acquire(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(
        this.burst,
        this.tokens + ((now - this.lastRefill) / 1000) * this.ratePerSec
      );
      this.lastRefill = now;

      // The check and the decrement share a synchronous block, so two callers
      // can never both spend the same token.
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await sleep(Math.max(((1 - this.tokens) / this.ratePerSec) * 1000, 10));
    }
  }
}

/**
 * Run `fn` over `items` with at most `limit` in flight, preserving order.
 *
 * Pairs with RateLimiter: the limiter decides how often a request may start,
 * this decides how many may be waiting on the network at once, so latency
 * overlaps instead of accumulating.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  };

  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker)
  );
  return results;
}

/**
 * Cached LWA access token.
 *
 * Amazon issues these with an hour's life, but the comprehensive sync runs
 * across many short serverless invocations and asked for a brand new one at
 * the top of every single call — up to forty round trips, each paying a
 * request to Amazon's auth endpoint before doing any actual work, and each
 * counting against that endpoint's own rate limit.
 *
 * Module scope means a warm instance reuses the token and a cold one fetches
 * once. The token is account-wide rather than per-user, so sharing it between
 * requests on an instance is correct, not a leak.
 */
type CachedToken = { value: string; expiresAt: number };

let cachedToken: CachedToken | null = null;
let tokenInFlight: Promise<string> | null = null;

/** Refresh this long before the token actually dies, so it cannot expire mid-request. */
const TOKEN_SAFETY_MARGIN_MS = 5 * 60_000;

async function requestAccessToken(): Promise<string> {
  try {
    const response = await axios.post('https://api.amazon.com/auth/o2/token', {
      grant_type: 'refresh_token',
      refresh_token: process.env.SP_API_REFRESH_TOKEN,
      client_id: process.env.SP_API_CLIENT_ID,
      client_secret: process.env.SP_API_CLIENT_SECRET,
    });

    const token: string = response.data.access_token;
    // `expires_in` is seconds; fall back to the documented hour if absent.
    const lifetimeMs = (Number(response.data.expires_in) || 3600) * 1000;
    cachedToken = {
      value: token,
      expiresAt: Date.now() + Math.max(lifetimeMs - TOKEN_SAFETY_MARGIN_MS, 30_000),
    };
    return token;
  } catch (error) {
    const data = (error as { response?: { status?: number; data?: unknown } })?.response;
    if (data) {
      const detail = describeAmazonError(
        typeof data.data === 'string' ? data.data : JSON.stringify(data.data ?? '')
      );
      console.error(`[amazon] LWA token request ${data.status}:`, detail);
      throw new AmazonAuthError(explainAuthFailure(detail), data.status ?? 0, detail);
    }
    console.error('[amazon] LWA token request failed:', error);
    throw new Error('Could not reach Amazon to sign in. Try again in a minute.');
  }
}

export async function getAccessToken(): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAt) return cachedToken.value;

  // Two stages of one sync can start together on a warm instance; without
  // this they would each open their own auth request.
  if (tokenInFlight) return tokenInFlight;

  tokenInFlight = requestAccessToken().finally(() => { tokenInFlight = null; });
  return tokenInFlight;
}

/** Drop the cached token, forcing the next call to fetch a fresh one. */
export function invalidateAccessToken(): void {
  cachedToken = null;
}

export function spFetch(path: string, token: string, init?: RequestInit) {
  return fetch(`${SP_API_ENDPOINT}${path}`, {
    ...init,
    headers: {
      'x-amz-access-token': token,
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
}

export type FbaSummary = {
  /** totalQuantity — the headline figure Seller Central shows. */
  qty: number;
  name: string;
  asin: string;
  /** Amazon's fulfilment-network SKU, the label on the unit (X00…). */
  fnsku: string;
  /** Ready to ship right now. */
  fulfillable: number;
  /** Working + shipped + receiving, i.e. stock already on its way to Amazon. */
  inbound: number;
  reserved: number;
  unfulfillable: number;
};

/**
 * Fetch FBA quantities for a batch of SKUs, following pagination within the
 * batch and backing off on throttling.
 *
 * Shared by the fast and full syncs so the two can't drift — the full sync
 * previously had its own copy that ignored pagination.
 */
async function fetchFbaBatch(
  skus: string[],
  token: string
): Promise<{ map: Map<string, FbaSummary>; failed: boolean }> {
  const map = new Map<string, FbaSummary>();
  const base =
    `/fba/inventory/v1/summaries?details=true` +
    `&granularityType=Marketplace&granularityId=${UK_MARKETPLACE_ID}` +
    `&marketplaceIds=${UK_MARKETPLACE_ID}` +
    `&sellerSkus=${skus.map(s => encodeURIComponent(s)).join(',')}`;

  let nextToken: string | null = null;
  let firstPage = true;

  do {
    const url: string = firstPage ? base : `${base}&nextToken=${encodeURIComponent(nextToken!)}`;
    let attempts = 0;
    let ok = false;

    while (attempts < 4 && !ok) {
      attempts++;
      const res = await spFetch(url, token);

      if (res.status === 429 || res.status === 503) {
        await sleep(1500 * attempts);
        continue;
      }
      if (!res.ok) {
        // Stock is the whole point of this call, so any 401/403 is fatal
        // rather than one more failed batch. authErrorFrom also drops the
        // cached token so the next attempt authenticates afresh.
        if (res.status === 401 || res.status === 403) {
          const err = await authErrorFrom(res);
          console.error(`[amazon] FBA batch ${res.status}:`, err.detail);
          throw err;
        }
        const body = await res.text();
        console.error(`[amazon] FBA batch ${res.status}:`, body.substring(0, 200));
        return { map, failed: true };
      }

      const data = await res.json();
      for (const item of data.payload?.inventorySummaries || []) {
        const sku = (item.sellerSku || '').trim();
        if (!sku) continue;
        const d = item.inventoryDetails || {};
        const n = (v: unknown) => (typeof v === 'number' ? v : 0);
        map.set(sku.toUpperCase(), {
          qty: n(item.totalQuantity),
          name: item.productName || '',
          asin: item.asin || '',
          fnsku: typeof item.fnsku === 'string' ? item.fnsku.trim() : '',
          fulfillable: n(d.fulfillableQuantity),
          inbound:
            n(d.inboundWorkingQuantity) +
            n(d.inboundShippedQuantity) +
            n(d.inboundReceivingQuantity),
          reserved: n(d.reservedQuantity?.totalReservedQuantity),
          unfulfillable: n(d.unfulfillableQuantity?.totalUnfulfillableQuantity),
        });
      }
      nextToken = data.pagination?.nextToken || null;
      ok = true;
    }

    if (!ok) {
      console.error('[amazon] FBA batch exhausted retries');
      return { map, failed: true };
    }

    firstPage = false;
    if (nextToken) await sleep(FBA_THROTTLE_MS);
  } while (nextToken);

  return { map, failed: false };
}

/** Fetch FBA quantities for every SKU, in throttled batches. */
export async function fetchFbaQuantities(
  skus: string[],
  token: string
): Promise<{ map: Map<string, FbaSummary>; failedBatches: number }> {
  const map = new Map<string, FbaSummary>();
  let failedBatches = 0;

  for (let i = 0; i < skus.length; i += FBA_BATCH_SIZE) {
    const batch = skus.slice(i, i + FBA_BATCH_SIZE);
    const { map: batchMap, failed } = await fetchFbaBatch(batch, token);
    if (failed) failedBatches++;
    for (const [k, v] of batchMap) map.set(k, v);
    if (i + FBA_BATCH_SIZE < skus.length) await sleep(FBA_THROTTLE_MS);
  }

  return { map, failedBatches };
}

/**
 * Resolve each ASIN to its variation-family parent via the Catalog Items API.
 *
 * A child ASIN reports `parentAsins`; a parent reports `childAsins` and is
 * its own family root. Anything unresolved is simply left out of the map,
 * and the caller treats those SKUs as standalone products — grouping is a
 * presentation nicety, so it must never fail a stock sync.
 */
export async function fetchParentAsins(
  asins: string[],
  token: string
): Promise<Map<string, string>> {
  const parents = new Map<string, string>();
  const unique = Array.from(new Set(asins.filter(Boolean)));

  for (let i = 0; i < unique.length; i += CATALOG_BATCH_SIZE) {
    const batch = unique.slice(i, i + CATALOG_BATCH_SIZE);
    const url =
      `/catalog/2022-04-01/items` +
      `?identifiers=${batch.map(encodeURIComponent).join(',')}` +
      `&identifiersType=ASIN` +
      `&marketplaceIds=${UK_MARKETPLACE_ID}` +
      `&includedData=relationships`;

    try {
      let attempts = 0;
      while (attempts < 3) {
        attempts++;
        const res = await spFetch(url, token);

        if (res.status === 429 || res.status === 503) {
          await sleep(1500 * attempts);
          continue;
        }
        if (!res.ok) {
          const detail = describeAmazonError(await res.text());
          if (isCredentialFailure(res.status, detail)) {
            invalidateAccessToken();
            throw new AmazonAuthError(explainAuthFailure(detail), res.status, detail);
          }
          console.error(`[amazon] catalog batch ${res.status}:`, detail);
          break;
        }

        const data = await res.json();
        for (const item of data.items || []) {
          const asin: string = item.asin;
          if (!asin) continue;

          let parent = '';
          for (const entry of item.relationships || []) {
            for (const rel of entry.relationships || []) {
              if (Array.isArray(rel.parentAsins) && rel.parentAsins.length > 0) {
                parent = rel.parentAsins[0];
                break;
              }
              // Reported as a parent itself — it roots its own family.
              if (Array.isArray(rel.childAsins) && rel.childAsins.length > 0) {
                parent = asin;
              }
            }
            if (parent) break;
          }

          if (parent) parents.set(asin, parent);
        }
        break;
      }
    } catch (e) {
      if (e instanceof AmazonAuthError) throw e;
      console.error('[amazon] catalog batch failed:', e);
    }

    if (i + CATALOG_BATCH_SIZE < unique.length) await sleep(CATALOG_THROTTLE_MS);
  }

  return parents;
}


export type InboundLine = {
  shipmentId: string;
  shipmentName: string;
  status: string;
  sku: string;
  quantityShipped: number;
  quantityReceived: number;
};

/**
 * List FBA inbound shipments and their line items — stock the seller has
 * sent to Amazon that Amazon has acknowledged but not yet made sellable.
 *
 * This is the signal Phase 3 deducts against: once a pallet is on its way to
 * a fulfilment centre it is no longer in the office, so shop stock should
 * fall by exactly the shipped quantity.
 *
 * Requires the FBA Inbound role on the SP-API app. Returns an empty list on
 * any failure so a missing role degrades to "no deductions" rather than
 * breaking the whole sync.
 */
export async function fetchInboundShipments(
  token: string,
  statuses: string[] = ['WORKING', 'SHIPPED', 'RECEIVING']
): Promise<InboundLine[]> {
  const lines: InboundLine[] = [];

  type Shipment = { ShipmentId?: string; ShipmentName?: string; ShipmentStatus?: string };
  const shipments: Shipment[] = [];

  let nextToken: string | null = null;
  let guard = 0;
  const limiter = new RateLimiter(INBOUND_RATE_PER_SEC, INBOUND_BURST);

  try {
    do {
      guard++;
      await limiter.acquire();
      const url = nextToken
        ? `/fba/inbound/v0/shipments?MarketplaceId=${UK_MARKETPLACE_ID}` +
          `&QueryType=NEXT_TOKEN&NextToken=${encodeURIComponent(nextToken)}`
        : `/fba/inbound/v0/shipments?MarketplaceId=${UK_MARKETPLACE_ID}` +
          `&QueryType=SHIPMENT&ShipmentStatusList=${statuses.join(',')}`;

      const res = await spFetch(url, token);
      if (res.status === 429 || res.status === 503) {
        await sleep(1500);
        continue;
      }
      if (!res.ok) {
        const detail = describeAmazonError(await res.text());
        if (isCredentialFailure(res.status, detail)) {
          invalidateAccessToken();
          throw new AmazonAuthError(explainAuthFailure(detail), res.status, detail);
        }
        console.error(`[amazon] inbound shipments ${res.status}:`, detail);
        return [];
      }

      const data = await res.json();
      const batch: Shipment[] = data.payload?.ShipmentData || [];
      shipments.push(...batch);
      nextToken = data.payload?.NextToken || null;
    } while (nextToken && guard < 20);
  } catch (e) {
    if (e instanceof AmazonAuthError) throw e;
    console.error('[amazon] inbound shipment listing failed:', e);
    return [];
  }

  // One request per shipment, previously run strictly one at a time with a
  // 600ms sleep after each — so thirty shipments cost about thirty seconds of
  // mostly waiting. The limiter still respects Amazon's 2/sec, but requests
  // now overlap and the burst allowance is used, which is what the endpoint
  // is documented to permit.
  const withIds = shipments.filter((s): s is Shipment & { ShipmentId: string } => !!s.ShipmentId);

  const perShipment = await mapWithConcurrency(
    withIds,
    INBOUND_CONCURRENCY,
    async (shipment): Promise<InboundLine[]> => {
      const id = shipment.ShipmentId;
      const out: InboundLine[] = [];
      try {
        await limiter.acquire();
        const res = await spFetch(
          `/fba/inbound/v0/shipments/${encodeURIComponent(id)}/items?MarketplaceId=${UK_MARKETPLACE_ID}`,
          token
        );
        if (!res.ok) {
          const detail = describeAmazonError(await res.text());
          if (isCredentialFailure(res.status, detail)) {
            invalidateAccessToken();
            throw new AmazonAuthError(explainAuthFailure(detail), res.status, detail);
          }
          console.error(`[amazon] inbound items ${id} -> ${res.status}:`, detail);
          return out;
        }

        const data = await res.json();
        for (const item of data.payload?.ItemData || []) {
          const sku = (item.SellerSKU || '').trim();
          if (!sku) continue;
          out.push({
            shipmentId: id,
            shipmentName: shipment.ShipmentName || '',
            status: shipment.ShipmentStatus || '',
            sku,
            quantityShipped: typeof item.QuantityShipped === 'number' ? item.QuantityShipped : 0,
            quantityReceived: typeof item.QuantityReceived === 'number' ? item.QuantityReceived : 0,
          });
        }
      } catch (e) {
        if (e instanceof AmazonAuthError) throw e;
        // One unreadable shipment must not lose the other twenty-nine.
        console.error(`[amazon] inbound items ${id} failed:`, e);
      }
      return out;
    }
  );

  for (const group of perShipment) lines.push(...group);
  return lines;
}

export type RecentReport = {
  reportId: string;
  documentId: string;
  createdAt: string;
  ageMinutes: number;
};

/**
 * Find a finished report of `reportType` that is still fresh enough to reuse.
 *
 * Requesting `GET_MERCHANT_LISTINGS_ALL_DATA` puts a job in Amazon's queue and
 * it can be minutes before the data comes back — which was the entire reason
 * the full sync appeared to hang. It used to ask for a brand new report on
 * every single run, discarding one built moments earlier.
 *
 * Listings, ASINs and fulfilment channels change rarely, so a report from
 * earlier today answers the question just as well as one built now.
 *
 * Returns null on any failure: a lookup problem should cost a fresh report,
 * never the sync. The exception is a credential failure, which would only
 * fail again on the very next request, so it is thrown here where the cause
 * is clearest.
 */
export async function findRecentReport(
  token: string,
  reportType: string,
  maxAgeMs: number
): Promise<RecentReport | null> {
  const url =
    `/reports/2021-06-30/reports` +
    `?reportTypes=${encodeURIComponent(reportType)}` +
    `&processingStatuses=DONE` +
    `&marketplaceIds=${UK_MARKETPLACE_ID}` +
    `&pageSize=10`;

  try {
    const res = await spFetch(url, token);
    if (!res.ok) {
      const detail = describeAmazonError(await res.text());
      if (isCredentialFailure(res.status, detail)) {
        invalidateAccessToken();
        throw new AmazonAuthError(explainAuthFailure(detail), res.status, detail);
      }
      console.error(`[amazon] recent report lookup ${res.status}:`, detail);
      return null;
    }

    const data = await res.json();
    const now = Date.now();
    let best: { report: RecentReport; created: number } | null = null;

    for (const entry of data.reports || []) {
      if (!entry?.reportDocumentId || !entry?.reportId) continue;

      const stamp = entry.processingEndTime || entry.createdTime;
      const created = Date.parse(stamp ?? '');
      if (!Number.isFinite(created)) continue;

      // A negative age means our clock and Amazon's disagree; treat it as
      // unusable rather than as infinitely fresh.
      const age = now - created;
      if (age < 0 || age > maxAgeMs) continue;

      if (!best || created > best.created) {
        best = {
          created,
          report: {
            reportId: entry.reportId,
            documentId: entry.reportDocumentId,
            createdAt: stamp,
            ageMinutes: Math.round(age / 60_000),
          },
        };
      }
    }

    return best?.report ?? null;
  } catch (e) {
    if (e instanceof AmazonAuthError) throw e;
    console.error('[amazon] recent report lookup failed:', e);
    return null;
  }
}
