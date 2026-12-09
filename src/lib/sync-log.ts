import type { NextRequest } from 'next/server';
import { auth } from '@/auth';
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';

type Channel = 'amazon' | 'shopify' | 'ebay';
type QtyField = 'fba_quantity' | 'shopify_quantity' | 'ebay_quantity';

type Options = {
  channel: Channel;
  /** 'stock' for the quick quantity refresh, 'full' for the Amazon rebuild. */
  kind: 'stock' | 'full';
  /**
   * The quantity this sync writes. When set, the column is snapshotted
   * before and after so the log can show exactly which SKUs moved. Left
   * unset for the resumable full Amazon refresh, which spans many requests.
   */
  field?: QtyField;
  /** Turn a successful response body into a one-line summary. */
  summarize: (body: Record<string, unknown>) => string;
  /**
   * Whether a successful response is a finished sync worth logging. The full
   * refresh answers each intermediate step with done:false.
   */
  isFinal?: (body: Record<string, unknown>) => boolean;
};

type Handler = (request: NextRequest) => Promise<Response>;

async function snapshot(field: QtyField): Promise<Map<string, number>> {
  const sql = getDb();
  // `field` is one of three literal column names, never user input.
  const rows = (await sql.query(
    `SELECT sku, COALESCE(${field}, 0)::int AS qty FROM inventory`
  )) as Array<{ sku: string; qty: number }>;
  return new Map(rows.map(r => [r.sku, r.qty]));
}

/**
 * Who started the sync: 'cron' for the scheduler's bearer token, the signed-in
 * user's email otherwise, or undefined when the caller is not allowed to.
 */
export async function requestActor(request: NextRequest): Promise<string | null | undefined> {
  const secret = process.env.CRON_SECRET;
  if (secret && request.headers.get('authorization') === `Bearer ${secret}`) return 'cron';
  const session = await auth();
  if (!session) return undefined;
  return session.user?.email || null;
}

function errorText(body: Record<string, unknown>, status: number): string {
  const pick = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  return pick(body.message) || pick(body.error) || `Request failed (${status})`;
}

/**
 * Wrap a sync route so every attempt lands in the history log.
 *
 * Logging never changes the response and never fails the sync: a database
 * hiccup while writing the log is reported to the server console and the
 * caller still gets the sync's own answer.
 *
 * Unauthorised calls and "not connected" refusals are not sync attempts and
 * are left out.
 */
export function withSyncLog(opts: Options, handler: Handler): Handler {
  return async (request: NextRequest) => {
    // Unauthorised callers go straight to the handler's own 401, without
    // touching the database on their behalf.
    const actor = await requestActor(request);
    if (actor === undefined) return handler(request);

    const started = Date.now();
    let before: Map<string, number> | null = null;

    if (opts.field) {
      try {
        await ensureSchema();
        before = await snapshot(opts.field);
      } catch (e) {
        console.error('[sync-log] snapshot before sync failed:', e);
      }
    }

    const response = await handler(request);

    try {
      if (response.status === 401) return response;
      const body = (await response.clone().json().catch(() => ({}))) as Record<string, unknown>;
      if (body.error === 'NOT_CONNECTED' || body.error === 'Shopify not connected') return response;
      if (response.ok && opts.isFinal && !opts.isFinal(body)) return response;

      await ensureSchema();
      const sql = getDb();
      const ok = response.ok;

      let skus: string[] = [];
      let befores: number[] = [];
      let afters: number[] = [];
      if (ok && opts.field && before) {
        const after = await snapshot(opts.field);
        for (const [sku, qty] of after) {
          const was = before.get(sku) ?? 0;
          if (was !== qty) {
            skus.push(sku);
            befores.push(was);
            afters.push(qty);
          }
        }
        // A single bad sync could in principle touch everything; keep the
        // log proportionate.
        if (skus.length > 2000) {
          skus = skus.slice(0, 2000);
          befores = befores.slice(0, 2000);
          afters = afters.slice(0, 2000);
        }
      }

      const summary = ok ? opts.summarize(body) : errorText(body, response.status);
      const rows = (await sql`
        INSERT INTO sync_runs (channel, kind, ok, summary, triggered_by, elapsed_ms)
        VALUES (${opts.channel}, ${opts.kind}, ${ok}, ${summary.slice(0, 500)}, ${actor}, ${Date.now() - started})
        RETURNING id
      `) as Array<{ id: number }>;

      if (skus.length > 0 && rows[0]) {
        await sql`
          INSERT INTO sync_run_items (run_id, sku, before_qty, after_qty)
          SELECT ${rows[0].id}, t.sku, t.b, t.a
          FROM unnest(${skus}::text[], ${befores}::int[], ${afters}::int[]) AS t(sku, b, a)
        `;
      }
    } catch (e) {
      console.error('[sync-log] could not record sync run:', e);
    }

    return response;
  };
}
