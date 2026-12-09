import { getDb } from '@/lib/db';

/**
 * The write queue and the lease that serialises writers.
 *
 * Every write to the sheet happens while holding a single lease row, so two
 * serverless instances can never interleave their writes and land an older
 * value after a newer one. Whoever holds the lease reads the current figures
 * from the database after taking it, which is what makes the last write the
 * right one.
 */

/** Long enough for a read-and-write cycle; short enough to recover from a crash. */
export const LEASE_TTL_SECONDS = 45;

/** Queued in place of a SKU when a full sync could not get the lease in time. */
export const FULL_SYNC_SENTINEL = '__sheet_full_sync__';

export type PendingEntry = { sku: string; queuedAt: string; trigger: string | null };

export async function tryClaimLease(holder: string): Promise<boolean> {
  const sql = getDb();
  const rows = (await sql`
    INSERT INTO sheet_sync_lock (id, holder, expires_at)
    VALUES (1, ${holder}, NOW() + (${LEASE_TTL_SECONDS}::int * INTERVAL '1 second'))
    ON CONFLICT (id) DO UPDATE
      SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
      WHERE sheet_sync_lock.expires_at < NOW()
    RETURNING holder
  `) as Array<{ holder: string }>;
  return rows.length > 0 && rows[0].holder === holder;
}

export async function extendLease(holder: string): Promise<void> {
  const sql = getDb();
  await sql`
    UPDATE sheet_sync_lock
    SET expires_at = NOW() + (${LEASE_TTL_SECONDS}::int * INTERVAL '1 second')
    WHERE id = 1 AND holder = ${holder}
  `;
}

export async function releaseLease(holder: string): Promise<void> {
  const sql = getDb();
  await sql`
    UPDATE sheet_sync_lock SET expires_at = NOW() - INTERVAL '1 second'
    WHERE id = 1 AND holder = ${holder}
  `;
}

/** Postgres's clock, as text that round-trips exactly through `::timestamptz`. */
export async function dbNow(): Promise<string> {
  const sql = getDb();
  const rows = (await sql`SELECT NOW()::text AS now`) as Array<{ now: string }>;
  return rows[0].now;
}

export async function enqueue(skus: string[], trigger: string): Promise<void> {
  const unique = [...new Set(skus.filter(Boolean))];
  if (unique.length === 0) return;
  const sql = getDb();
  await sql`
    INSERT INTO sheet_sync_pending (sku, queued_at, trigger)
    SELECT s, NOW(), ${trigger} FROM unnest(${unique}::text[]) AS s
    ON CONFLICT (sku) DO UPDATE SET queued_at = EXCLUDED.queued_at, trigger = EXCLUDED.trigger
  `;
}

export async function selectPending(limit = 500): Promise<PendingEntry[]> {
  const sql = getDb();
  const rows = (await sql`
    SELECT sku, queued_at::text AS queued_at, trigger
    FROM sheet_sync_pending ORDER BY queued_at LIMIT ${limit}
  `) as Array<{ sku: string; queued_at: string; trigger: string | null }>;
  return rows.map(r => ({ sku: r.sku, queuedAt: r.queued_at, trigger: r.trigger }));
}

export async function pendingIsEmpty(): Promise<boolean> {
  const sql = getDb();
  const rows = (await sql`SELECT NOT EXISTS (SELECT 1 FROM sheet_sync_pending) AS empty`) as Array<{ empty: boolean }>;
  return rows[0]?.empty ?? true;
}

/**
 * Remove exactly the entries that were written. An entry re-queued while the
 * write was in flight has a newer `queued_at`, so it survives for the next
 * cycle instead of being lost.
 */
export async function deletePending(entries: PendingEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const sql = getDb();
  await sql`
    DELETE FROM sheet_sync_pending p
    USING unnest(${entries.map(e => e.sku)}::text[], ${entries.map(e => e.queuedAt)}::text[]) AS t(sku, q)
    WHERE p.sku = t.sku AND p.queued_at = t.q::timestamptz
  `;
}

/** A full sync covers everything queued before it read the database. */
export async function deletePendingUpTo(dbReadAt: string): Promise<void> {
  const sql = getDb();
  await sql`DELETE FROM sheet_sync_pending WHERE queued_at <= ${dbReadAt}::timestamptz`;
}

/** Has a successful full sync read the database at or after this moment? */
export async function fullSyncCoveredSince(since: string): Promise<boolean> {
  const sql = getDb();
  const rows = (await sql`
    SELECT EXISTS (
      SELECT 1 FROM sheet_sync_runs
      WHERE kind = 'full' AND ok AND db_read_at >= ${since}::timestamptz
    ) AS covered
  `) as Array<{ covered: boolean }>;
  return rows[0]?.covered ?? false;
}

export type WaitResult = 'claimed' | 'abandoned' | 'timeout';

/**
 * Poll for the lease, giving up early when waiting has become pointless.
 *
 * `shouldAbandon` is checked on every pass, so a flusher whose edits have
 * already been written by the current holder (the queue is empty) stops at
 * once rather than spinning until the deadline. Dependencies are injected so
 * this loop is tested without a database.
 */
export async function waitForLease(opts: {
  tryClaim: () => Promise<boolean>;
  shouldAbandon: () => Promise<boolean>;
  timeoutMs: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<WaitResult> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.timeoutMs;
  for (;;) {
    if (await opts.tryClaim()) return 'claimed';
    if (await opts.shouldAbandon()) return 'abandoned';
    if (now() >= deadline) return 'timeout';
    await sleep(opts.pollMs ?? 1000);
  }
}
