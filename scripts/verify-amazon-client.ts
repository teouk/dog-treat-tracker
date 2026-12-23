/**
 * Regression tests for the Amazon client: token caching, request pacing, and
 * the decision to reuse a recent listings report.
 *
 *   npm run verify:amazon
 *
 * `axios.post` is replaced before the client is imported, so this never
 * touches the network and needs no credentials. It has to live inside the
 * project: resolving `axios` by any other specifier yields a different module
 * instance, and the stub would silently miss.
 */
import axios from 'axios';

let calls = 0;
let failNext = false;

(axios as unknown as { post: unknown }).post = async () => {
  calls++;
  if (failNext) { failNext = false; throw new Error('simulated auth failure'); }
  return { data: { access_token: `token-${calls}`, expires_in: 3600 } };
};

let failures = 0;
function check(label: string, condition: boolean, detail = '') {
  if (!condition) failures++;
  console.log(`[${condition ? '  ok  ' : ' FAIL '}] ${label}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const { getAccessToken, invalidateAccessToken } = await import('../src/lib/amazon');

  const first = await getAccessToken();
  check('first call fetches a token', calls === 1 && first === 'token-1', `calls=${calls}`);

  const second = await getAccessToken();
  check('second call is served from cache', calls === 1 && second === first, `calls=${calls}`);

  // The comprehensive sync used to pay one of these per round trip.
  const before = calls;
  invalidateAccessToken();
  const burst = await Promise.all(Array.from({ length: 10 }, () => getAccessToken()));
  check('10 concurrent callers make exactly 1 request', calls === before + 1,
    `made ${calls - before}`);
  check('all 10 receive the same token', new Set(burst).size === 1,
    [...new Set(burst)].join(', '));

  const afterBurst = await getAccessToken();
  check('still cached after the burst', calls === before + 1 && afterBurst === burst[0]);

  invalidateAccessToken();
  const refreshed = await getAccessToken();
  check('invalidate forces a refetch', calls === before + 2 && refreshed !== burst[0],
    `token=${refreshed}`);

  // A failed refresh must not wedge the cache — the next call has to retry.
  invalidateAccessToken();
  failNext = true;
  let threw = false;
  try { await getAccessToken(); } catch { threw = true; }
  check('an auth failure propagates to the caller', threw);

  const recovered = await getAccessToken();
  check('a later call recovers after a failure',
    typeof recovered === 'string' && recovered.startsWith('token-'), recovered);

  await rateLimiterChecks();
  await concurrencyChecks();
  await reportReuseChecks();
  await authFailureChecks();

  console.log(failures === 0 ? '\nAMAZON CLIENT OK' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

async function rateLimiterChecks() {
  console.log('\n-- rate limiter --');
  const { RateLimiter } = await import('../src/lib/amazon');

  // The burst allowance must be spendable immediately; the old fixed sleep
  // would have taken 30 x 600ms = 18s to do the same work.
  const burst = new RateLimiter(2, 30);
  let start = Date.now();
  for (let i = 0; i < 30; i++) await burst.acquire();
  const burstMs = Date.now() - start;
  check('30 burst tokens are granted immediately', burstMs < 200, `${burstMs}ms`);

  // Once the bucket is empty it must settle to the sustained rate.
  start = Date.now();
  await burst.acquire();
  const nextMs = Date.now() - start;
  check('the 31st request waits for a refill (~500ms at 2/sec)',
    nextMs >= 400 && nextMs < 1200, `${nextMs}ms`);

  // Concurrent acquirers must not double-spend a token.
  const tight = new RateLimiter(100, 4);
  start = Date.now();
  await Promise.all(Array.from({ length: 8 }, () => tight.acquire()));
  const concurrentMs = Date.now() - start;
  check('8 concurrent acquires on a burst-4 bucket are throttled',
    concurrentMs >= 30, `${concurrentMs}ms for the 4 over budget`);
}

async function concurrencyChecks() {
  console.log('\n-- mapWithConcurrency --');
  const { mapWithConcurrency } = await import('../src/lib/amazon');

  let inFlight = 0;
  let peak = 0;
  const items = Array.from({ length: 20 }, (_, i) => i);

  const out = await mapWithConcurrency(items, 4, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 5));
    inFlight--;
    return n * 2;
  });

  check('never exceeds the concurrency limit', peak <= 4, `peak ${peak}`);
  check('actually runs in parallel', peak > 1, `peak ${peak}`);
  check('results keep input order', out.every((v, i) => v === i * 2));
  check('empty input is handled', (await mapWithConcurrency([], 4, async () => 1)).length === 0);

  // One failing item must not abort the rest — inbound shipments rely on this.
  const partial = await mapWithConcurrency([1, 2, 3], 2, async (n) => {
    try { if (n === 2) throw new Error('boom'); return n; } catch { return -1; }
  });
  check('a handled failure does not lose the other items',
    JSON.stringify(partial) === '[1,-1,3]', JSON.stringify(partial));
}

async function reportReuseChecks() {
  console.log('\n-- findRecentReport --');
  const amazon = await import('../src/lib/amazon');
  const realFetch = globalThis.fetch;

  const stub = (reports: unknown[], ok = true) => {
    globalThis.fetch = (async () => ({
      ok,
      status: ok ? 200 : 500,
      json: async () => ({ reports }),
      text: async () => '',
    })) as unknown as typeof fetch;
  };

  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
  const SIX_HOURS = 6 * 60 * 60_000;

  stub([{ reportId: 'r1', reportDocumentId: 'd1', processingEndTime: minutesAgo(30) }]);
  const fresh = await amazon.findRecentReport('tok', 'TYPE', SIX_HOURS);
  check('a 30-minute-old report is reused', fresh?.documentId === 'd1' && fresh?.ageMinutes === 30,
    JSON.stringify(fresh));

  stub([{ reportId: 'r1', reportDocumentId: 'd1', processingEndTime: minutesAgo(600) }]);
  check('a 10-hour-old report is rejected',
    (await amazon.findRecentReport('tok', 'TYPE', SIX_HOURS)) === null);

  stub([
    { reportId: 'old', reportDocumentId: 'dOld', processingEndTime: minutesAgo(300) },
    { reportId: 'new', reportDocumentId: 'dNew', processingEndTime: minutesAgo(10) },
    { reportId: 'mid', reportDocumentId: 'dMid', processingEndTime: minutesAgo(120) },
  ]);
  const newest = await amazon.findRecentReport('tok', 'TYPE', SIX_HOURS);
  check('the newest eligible report wins', newest?.documentId === 'dNew', JSON.stringify(newest));

  stub([{ reportId: 'r1', processingEndTime: minutesAgo(5) }]);
  check('a report with no document id is skipped',
    (await amazon.findRecentReport('tok', 'TYPE', SIX_HOURS)) === null);

  // Clock skew: a report stamped in the future is unusable, not infinitely fresh.
  stub([{ reportId: 'r1', reportDocumentId: 'd1', processingEndTime: minutesAgo(-90) }]);
  check('a future-dated report is rejected (clock skew)',
    (await amazon.findRecentReport('tok', 'TYPE', SIX_HOURS)) === null);

  stub([], false);
  check('a failed lookup returns null rather than throwing',
    (await amazon.findRecentReport('tok', 'TYPE', SIX_HOURS)) === null);

  globalThis.fetch = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
  check('a network error returns null rather than throwing',
    (await amazon.findRecentReport('tok', 'TYPE', SIX_HOURS)) === null);

  globalThis.fetch = realFetch;
}

/**
 * The production failure, Aug–Nov 2026: the LWA client secret expired, every
 * FBA call came back 403, and the fast sync reported success with nothing
 * updated. These pin down that it now fails loudly and says what to fix.
 */
async function authFailureChecks() {
  console.log('\n-- credential failures --');
  const amazon = await import('../src/lib/amazon');
  const realFetch = globalThis.fetch;
  const realError = console.error;
  console.error = () => {};

  // Amazon's exact body from the Vercel logs.
  const expiredBody = JSON.stringify({
    errors: [{
      code: 'Unauthorized',
      message: 'Access to requested resource is denied.',
      details: 'The LWA secret token you provided has expired.',
    }],
  });
  const roleBody = JSON.stringify({
    errors: [{ code: 'Unauthorized', message: 'Access to requested resource is denied.' }],
  });

  const respond = (status: number, body: string) => {
    let hits = 0;
    globalThis.fetch = (async () => {
      hits++;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => JSON.parse(body),
        text: async () => body,
      };
    }) as unknown as typeof fetch;
    return () => hits;
  };

  const threw = async (p: Promise<unknown>) => {
    try { await p; return null; } catch (e) { return e; }
  };

  // Amazon spells it `fnSku`; reading `fnsku` silently stored nothing for months.
  respond(200, JSON.stringify({
    payload: { inventorySummaries: [{ sellerSku: 'A', fnSku: ' X001TEST ', asin: 'B0', totalQuantity: 7 }] },
  }));
  const read = (await amazon.fetchFbaQuantities(['A'], 'tok')).map.get('A');
  check("the FNSKU is read from Amazon's fnSku field", read?.fnsku === 'X001TEST' && read.qty === 7);

  respond(403, expiredBody);
  const fba = await threw(amazon.fetchFbaQuantities(['A', 'B'], 'tok'));
  check('FBA 403 throws instead of counting a failed batch',
    fba instanceof amazon.AmazonAuthError, String(fba));
  check('the message says to rotate the client secret',
    fba instanceof Error && /rotate the client secret/.test(fba.message)
      && /SP_API_CLIENT_SECRET/.test(fba.message),
    fba instanceof Error ? fba.message : '');
  check("Amazon's own wording is kept as detail",
    fba instanceof amazon.AmazonAuthError && /has expired/.test(fba.detail));

  respond(403, expiredBody);
  check('report lookup throws on an expired secret rather than returning null',
    (await threw(amazon.findRecentReport('tok', 'TYPE', 1000))) instanceof amazon.AmazonAuthError);

  respond(403, expiredBody);
  check('catalog lookup throws on an expired secret',
    (await threw(amazon.fetchParentAsins(['B000'], 'tok'))) instanceof amazon.AmazonAuthError);

  respond(403, expiredBody);
  check('inbound shipments throw on an expired secret',
    (await threw(amazon.fetchInboundShipments('tok'))) instanceof amazon.AmazonAuthError);

  // A missing role is a 403 too, and those stages must still degrade quietly.
  respond(403, roleBody);
  const inbound = await threw(amazon.fetchInboundShipments('tok'));
  check('inbound still degrades to empty when only a role is missing', inbound === null);

  respond(403, roleBody);
  check('catalog still degrades to empty when only a role is missing',
    (await threw(amazon.fetchParentAsins(['B000'], 'tok'))) === null);

  respond(403, expiredBody);
  check('spJson throws AmazonAuthError on 403',
    (await threw(amazon.spJson('/x', 'tok'))) instanceof amazon.AmazonAuthError);

  respond(400, JSON.stringify({ errors: [{ code: 'InvalidInput', message: 'bad marketplace' }] }));
  const bad = await threw(amazon.spJson('/x', 'tok'));
  check("spJson surfaces Amazon's message on other errors",
    bad instanceof amazon.AmazonApiError && /bad marketplace/.test(bad.message),
    bad instanceof Error ? bad.message : '');

  check('invalid_grant is explained as a refresh-token problem',
    /SP_API_REFRESH_TOKEN/.test(amazon.explainAuthFailure('invalid_grant — The request has an invalid grant parameter')));

  console.error = realError;
  globalThis.fetch = realFetch;
}

main().catch(err => { console.error(err); process.exit(1); });
