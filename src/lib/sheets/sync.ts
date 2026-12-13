import { randomUUID } from 'node:crypto';
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';
import {
  getSheetsConfig, quoteTab, spreadsheetUrl, SheetsConfigError, SHEET_LAST_ROW,
  type SheetsConfig,
} from './config';
import { batchUpdateValues, getSpreadsheetMeta, getValues, type SpreadsheetMeta } from './client';
import { SheetsAuthError } from './google-auth';
import {
  assertSafeStockWrites, extractSheetRows, matchSheet, planStockWrites, resolveSheetLayout, skuKey,
  SheetLayoutError,
  type InventoryRecord, type MatchResult, type SheetLayout, type SheetRow, type SkuAlias, type WritePlan,
} from './match';
import { buildAuditGrid, writeAudit, writeAuditFailure } from './audit';
import * as queue from './queue';
import { FULL_SYNC_SENTINEL, type PendingEntry } from './queue';

/**
 * Orchestration for the Google Sheets bridge sync.
 *
 * The database is the system of record. Everything here runs after the stock
 * change has committed, never throws into the caller, and records every
 * attempt — good or bad — in `sheet_sync_runs`. See docs/google-sheets-sync.md.
 */

/** Space write cycles so a long stock count stays far below 60 writes/min. */
const MIN_CYCLE_MS = 2500;
/** Let a burst of DEPO edits collect before the first write. */
const FLUSH_DEBOUNCE_MS = 1500;
const FLUSH_WAIT_MS = 22_000;
const FULL_WAIT_MS = 15_000;
/** Start no new cycle past this, so the function ends inside maxDuration (60 s). */
const DRAIN_BUDGET_MS = 48_000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export type SyncSummary = {
  kind: 'full' | 'targeted';
  trigger: string;
  spreadsheetTitle: string | null;
  matchedRows: number;
  unmatchedRows: number;
  unlistedSkus: number;
  suggestions: number;
  outsideValuation: number;
  untouchedRows: number;
  rowsChanged: number;
  cellsWritten: number;
  skus?: string[];
  auditError: string | null;
  elapsedMs: number;
};

export type SheetSyncOutcome =
  | { status: 'disabled'; reason: string }
  | { status: 'skipped'; reason: string }
  | { status: 'queued'; reason: string }
  | { status: 'failed'; error: string }
  | ({ status: 'synced' } & SyncSummary);

// --------------------------------------------------------------------------
// Reading
// --------------------------------------------------------------------------

export async function loadInventory(): Promise<InventoryRecord[]> {
  const sql = getDb();
  return (await sql`
    SELECT
      sku,
      fnsku,
      COALESCE(NULLIF(shop_name, ''), product_name) AS name,
      COALESCE(shop_stock, 0)::int       AS shop_stock,
      COALESCE(shopify_quantity, 0)::int AS shopify_quantity,
      COALESCE(fba_quantity, 0)::int     AS fba_quantity
    FROM inventory
  `) as InventoryRecord[];
}

export async function loadAliases(): Promise<SkuAlias[]> {
  const sql = getDb();
  return (await sql`SELECT sheet_sku, app_sku, target_row FROM sheet_sku_aliases`) as SkuAlias[];
}

export type SheetState = {
  /** Database clock just before the inventory was read. */
  dbReadAt: string;
  inventory: InventoryRecord[];
  meta: SpreadsheetMeta | null;
  layout: SheetLayout;
  rows: SheetRow[];
  match: MatchResult;
};

/**
 * Everything one cycle needs: the app's figures and the sheet as it stands
 * right now. The stock tab is re-read on every cycle, so a write always lands
 * on the row that carries the SKU at that moment, even if someone has edited
 * the sheet in between.
 */
export async function readSheetState(
  config: SheetsConfig,
  { withMeta }: { withMeta: boolean },
): Promise<SheetState> {
  const dbReadAt = await queue.dbNow();
  const [inventory, aliases] = await Promise.all([loadInventory(), loadAliases()]);

  let meta: SpreadsheetMeta | null = null;
  if (withMeta) {
    meta = await getSpreadsheetMeta(config);
    if (!meta.tabs.includes(config.tabName)) {
      throw new SheetLayoutError(
        `Tab "${config.tabName}" was not found in "${meta.title}". Tabs: ${meta.tabs.join(', ') || '(none)'}`,
      );
    }
  }

  const grid = await getValues(config, `${quoteTab(config.tabName)}!A1:I${SHEET_LAST_ROW}`, 'FORMULA');
  const layout = resolveSheetLayout(grid, `"${config.tabName}"`);
  const rows = extractSheetRows(grid, layout);
  const match = matchSheet(rows, inventory, aliases);
  return { dbReadAt, inventory, meta, layout, rows, match };
}

// --------------------------------------------------------------------------
// Logging
// --------------------------------------------------------------------------

async function logRun(entry: {
  kind: 'full' | 'targeted';
  trigger: string;
  actor: string | null;
  spreadsheetId: string | null;
  spreadsheetTitle?: string | null;
  ok: boolean;
  summary?: SyncSummary;
  error?: string | null;
  dbReadAt?: string | null;
  elapsedMs: number;
  skus?: string[];
}): Promise<void> {
  try {
    const sql = getDb();
    const s = entry.summary;
    await sql`
      INSERT INTO sheet_sync_runs (
        kind, trigger, triggered_by, spreadsheet_id, spreadsheet_title, ok,
        matched_rows, unmatched_rows, unlisted_skus, rows_changed, cells_written,
        skus, error, db_read_at, elapsed_ms
      ) VALUES (
        ${entry.kind}, ${entry.trigger}, ${entry.actor}, ${entry.spreadsheetId},
        ${entry.spreadsheetTitle ?? s?.spreadsheetTitle ?? null}, ${entry.ok},
        ${s?.matchedRows ?? null}, ${s?.unmatchedRows ?? null}, ${s?.unlistedSkus ?? null},
        ${s?.rowsChanged ?? null}, ${s?.cellsWritten ?? null},
        ${entry.skus && entry.skus.length ? entry.skus.slice(0, 500) : null},
        ${entry.error ? entry.error.slice(0, 1000) : null},
        ${entry.dbReadAt ?? null}, ${entry.elapsedMs}
      )
    `;
  } catch (e) {
    console.error('[sheets] could not record sync run:', message(e));
  }
}

// --------------------------------------------------------------------------
// Cycles — each runs while holding the lease
// --------------------------------------------------------------------------

function toBatch(plan: WritePlan) {
  return plan.writes.map(w => ({ range: w.range, values: [[w.to]] }));
}

async function fullCycle(config: SheetsConfig, trigger: string, actor: string | null): Promise<SheetSyncOutcome> {
  const started = Date.now();
  const at = new Date();
  let title: string | null = null;

  try {
    const state = await readSheetState(config, { withMeta: true });
    title = state.meta?.title ?? null;

    const plan = planStockWrites(state.rows, state.match.matched, state.inventory, config.tabName);
    assertSafeStockWrites(plan.writes, config.tabName, new Set(state.match.matched.map(m => m.rowNumber)));
    const cellsWritten = await batchUpdateValues(config, toBatch(plan));

    let auditError: string | null = null;
    try {
      await writeAudit(config, buildAuditGrid({
        at, trigger, actor,
        spreadsheetTitle: title ?? '',
        tabName: config.tabName,
        layout: state.layout,
        match: state.match,
        plan,
        inventory: state.inventory,
        cellsWritten,
      }), state.meta?.tabs ?? []);
    } catch (e) {
      // The stock cells are already right; a missing report is not worth
      // calling the whole sync failed over.
      auditError = message(e);
      console.error('[sheets] Sync_Audit not updated:', auditError);
    }

    await queue.deletePendingUpTo(state.dbReadAt);

    const summary: SyncSummary = {
      kind: 'full',
      trigger,
      spreadsheetTitle: title,
      matchedRows: state.match.matched.length,
      unmatchedRows: state.match.unmatched.length,
      unlistedSkus: state.match.unlisted.length,
      suggestions: state.match.unmatched.filter(u => u.suggestion).length,
      outsideValuation: state.match.outsideValuation.length,
      untouchedRows: state.match.untouched.length + plan.formulaSkipped.length,
      rowsChanged: plan.rowsChanged,
      cellsWritten,
      auditError,
      elapsedMs: Date.now() - started,
    };
    await logRun({
      kind: 'full', trigger, actor, spreadsheetId: config.spreadsheetId, ok: true, summary,
      error: auditError ? `Sync_Audit not updated: ${auditError}` : null,
      dbReadAt: state.dbReadAt, elapsedMs: summary.elapsedMs,
    });
    return { status: 'synced', ...summary };
  } catch (e) {
    const error = message(e);
    console.error(`[sheets] full sync failed (${trigger}):`, error);
    await logRun({
      kind: 'full', trigger, actor, spreadsheetId: config.spreadsheetId, spreadsheetTitle: title,
      ok: false, error, elapsedMs: Date.now() - started,
    });
    if (!(e instanceof SheetsAuthError)) await writeAuditFailure(config, at, trigger, actor, error);
    return { status: 'failed', error };
  }
}

async function targetedCycle(
  config: SheetsConfig,
  entries: PendingEntry[],
  trigger: string,
  actor: string | null,
): Promise<SheetSyncOutcome> {
  const started = Date.now();
  const skus = entries.map(e => e.sku).filter(s => s !== FULL_SYNC_SENTINEL);

  try {
    const state = await readSheetState(config, { withMeta: false });
    const wanted = new Set(skus.map(skuKey));
    const matched = state.match.matched.filter(m => wanted.has(skuKey(m.appSku)));
    const plan = planStockWrites(state.rows, matched, state.inventory, config.tabName);
    assertSafeStockWrites(plan.writes, config.tabName, new Set(matched.map(m => m.rowNumber)));
    const cellsWritten = await batchUpdateValues(config, toBatch(plan));
    await queue.deletePending(entries);

    const matchedSkus = new Set(matched.map(m => skuKey(m.appSku)));
    const summary: SyncSummary = {
      kind: 'targeted',
      trigger,
      spreadsheetTitle: null,
      matchedRows: matched.length,
      // Queued SKUs with no sheet row: nothing to write, reported in the log.
      unmatchedRows: skus.filter(s => !matchedSkus.has(skuKey(s))).length,
      unlistedSkus: state.match.unlisted.length,
      suggestions: 0,
      outsideValuation: matched.filter(m => state.match.outsideValuation.includes(m)).length,
      untouchedRows: plan.formulaSkipped.length,
      rowsChanged: plan.rowsChanged,
      cellsWritten,
      skus,
      auditError: null,
      elapsedMs: Date.now() - started,
    };
    await logRun({
      kind: 'targeted', trigger, actor, spreadsheetId: config.spreadsheetId, ok: true, summary,
      dbReadAt: state.dbReadAt, elapsedMs: summary.elapsedMs, skus,
    });
    return { status: 'synced', ...summary };
  } catch (e) {
    // The queue entries stay, so the next flush or full sync retries them.
    const error = message(e);
    console.error(`[sheets] targeted write failed (${trigger}):`, error);
    await logRun({
      kind: 'targeted', trigger, actor, spreadsheetId: config.spreadsheetId,
      ok: false, error, elapsedMs: Date.now() - started, skus,
    });
    return { status: 'failed', error };
  }
}

/**
 * Work through the queue while holding the lease. Cycles are spaced by
 * MIN_CYCLE_MS, which is where edits that arrive during a write pile up and
 * get written together.
 */
async function drain(
  holder: string,
  config: SheetsConfig,
  first: { full: boolean; trigger: string; actor: string | null },
  budgetEndsAt: number,
): Promise<SheetSyncOutcome | null> {
  let firstOutcome: SheetSyncOutcome | null = null;
  let wantFull = first.full;

  for (let cycle = 0; Date.now() < budgetEndsAt; cycle++) {
    if (cycle > 0) {
      if (await queue.pendingIsEmpty()) break;
      await sleep(MIN_CYCLE_MS);
    }
    await queue.extendLease(holder);

    let outcome: SheetSyncOutcome;
    const actor = cycle === 0 ? first.actor : null;
    if (wantFull) {
      outcome = await fullCycle(config, first.trigger, actor);
    } else {
      const entries = await queue.selectPending();
      if (entries.length === 0) break;
      const sentinel = entries.find(e => e.sku === FULL_SYNC_SENTINEL);
      const trigger = cycle === 0 ? first.trigger : (entries[0].trigger ?? 'queue');
      outcome = sentinel
        ? await fullCycle(config, sentinel.trigger ?? 'queued', actor)
        : await targetedCycle(config, entries, trigger, actor);
    }

    firstOutcome ??= outcome;
    wantFull = false;
    // A failing sheet would fail again at once; leave the queue for later.
    if (outcome.status === 'failed') break;
  }
  return firstOutcome;
}

/**
 * Drain, release, then look once more. Another writer that queued work while
 * this one was finishing may have given up waiting; without the second look
 * its entry could sit unwritten until the next sync.
 */
async function holdAndDrain(
  holder: string,
  config: SheetsConfig,
  first: { full: boolean; trigger: string; actor: string | null },
  budgetEndsAt: number,
): Promise<SheetSyncOutcome | null> {
  let outcome: SheetSyncOutcome | null = null;
  try {
    outcome = await drain(holder, config, first, budgetEndsAt);
  } finally {
    await queue.releaseLease(holder).catch(e => console.error('[sheets] lease release failed:', message(e)));
  }
  if (outcome?.status === 'failed') return outcome;

  while (Date.now() + MIN_CYCLE_MS < budgetEndsAt && !(await queue.pendingIsEmpty())) {
    await sleep(MIN_CYCLE_MS);
    if (!(await queue.tryClaimLease(holder))) break; // the new holder will drain it
    try {
      const more = await drain(holder, config, { full: false, trigger: 'queue', actor: null }, budgetEndsAt);
      outcome ??= more;
      if (more?.status === 'failed') break;
    } finally {
      await queue.releaseLease(holder).catch(e => console.error('[sheets] lease release failed:', message(e)));
    }
  }
  return outcome;
}

// --------------------------------------------------------------------------
// Entry points
// --------------------------------------------------------------------------

/**
 * Reconcile every matched row and rewrite Sync_Audit.
 *
 * `coalesceAfter` (a database timestamp) lets a scheduled sync stand down when
 * a full sync that read the database after that moment has already
 * succeeded — double clicks and back-to-back channel syncs become one write.
 * Manual and cron syncs leave it unset and always run.
 */
export async function runFullSheetSync(opts: {
  trigger: string;
  actor?: string | null;
  coalesceAfter?: string;
}): Promise<SheetSyncOutcome> {
  const { trigger, actor = null, coalesceAfter } = opts;
  const state = getSheetsConfig();
  if (state.status === 'off') return { status: 'disabled', reason: state.reason };

  try {
    await ensureSchema();
    if (state.status === 'misconfigured') {
      await logRun({
        kind: 'full', trigger, actor, spreadsheetId: state.spreadsheetId,
        ok: false, error: state.error, elapsedMs: 0,
      });
      return { status: 'failed', error: state.error };
    }

    const startedAt = Date.now();
    const holder = randomUUID();
    const covered = async () => !!coalesceAfter && (await queue.fullSyncCoveredSince(coalesceAfter));

    const waited = await queue.waitForLease({
      tryClaim: () => queue.tryClaimLease(holder),
      shouldAbandon: covered,
      timeoutMs: FULL_WAIT_MS,
    });
    if (waited === 'abandoned') {
      return { status: 'skipped', reason: 'a newer full sync already covered this change' };
    }
    if (waited === 'timeout') {
      // The current holder drains the queue before letting go, so this runs
      // as soon as it is done.
      await queue.enqueue([FULL_SYNC_SENTINEL], trigger);
      return { status: 'queued', reason: 'another sheet write is in progress; this sync will run right after it' };
    }

    if (await covered()) {
      await queue.releaseLease(holder);
      return { status: 'skipped', reason: 'a newer full sync already covered this change' };
    }

    const outcome = await holdAndDrain(
      holder, state.config, { full: true, trigger, actor }, startedAt + DRAIN_BUDGET_MS,
    );
    return outcome ?? { status: 'skipped', reason: 'nothing to do' };
  } catch (e) {
    const error = message(e);
    console.error(`[sheets] full sync crashed (${trigger}):`, error);
    return { status: 'failed', error };
  }
}

/**
 * Write the SKUs queued by DEPO edits and deliveries.
 *
 * Called once per edit, after the response. The short debounce lets a burst
 * collect; then exactly one invocation takes the lease and writes everything
 * queued so far. The rest wait, and stop the moment the queue is empty.
 */
export async function flushSheetQueue(opts: {
  trigger: string;
  actor?: string | null;
  debounceMs?: number;
}): Promise<SheetSyncOutcome> {
  const { trigger, actor = null, debounceMs = FLUSH_DEBOUNCE_MS } = opts;
  const state = getSheetsConfig();
  if (state.status === 'off') return { status: 'disabled', reason: state.reason };
  // Shown by /api/sheets/status from the config itself; logging it on every
  // edit would only bury the real history.
  if (state.status === 'misconfigured') return { status: 'failed', error: state.error };

  const startedAt = Date.now();
  try {
    if (debounceMs > 0) await sleep(debounceMs);
    await ensureSchema();
    const holder = randomUUID();

    const waited = await queue.waitForLease({
      tryClaim: () => queue.tryClaimLease(holder),
      shouldAbandon: () => queue.pendingIsEmpty(),
      timeoutMs: FLUSH_WAIT_MS,
    });
    if (waited === 'abandoned') return { status: 'skipped', reason: 'already written by another flush' };
    if (waited === 'timeout') {
      return { status: 'queued', reason: 'still queued; the current writer drains it before finishing' };
    }

    const outcome = await holdAndDrain(
      holder, state.config, { full: false, trigger, actor }, startedAt + DRAIN_BUDGET_MS,
    );
    return outcome ?? { status: 'skipped', reason: 'queue was empty' };
  } catch (e) {
    const error = message(e);
    console.error(`[sheets] flush crashed (${trigger}):`, error);
    return { status: 'failed', error };
  }
}

export type SheetSyncPlan = {
  spreadsheetTitle: string;
  spreadsheetUrl: string;
  tabName: string;
  layout: SheetLayout;
  match: MatchResult;
  plan: WritePlan;
};

/** Everything a full sync would do, without writing or taking the lease. */
export async function planSheetSync(): Promise<SheetSyncPlan> {
  const state = getSheetsConfig();
  if (state.status === 'off') throw new SheetsConfigError(`Google Sheets sync is off (${state.reason})`);
  if (state.status === 'misconfigured') throw new SheetsConfigError(state.error);
  await ensureSchema();

  const { config } = state;
  const read = await readSheetState(config, { withMeta: true });
  const plan = planStockWrites(read.rows, read.match.matched, read.inventory, config.tabName);
  assertSafeStockWrites(plan.writes, config.tabName, new Set(read.match.matched.map(m => m.rowNumber)));
  return {
    spreadsheetTitle: read.meta?.title ?? '',
    spreadsheetUrl: spreadsheetUrl(config.spreadsheetId),
    tabName: config.tabName,
    layout: read.layout,
    match: read.match,
    plan,
  };
}

// --------------------------------------------------------------------------
// Status, for the sync rail
// --------------------------------------------------------------------------

export type SheetRunInfo = {
  kind: string;
  trigger: string;
  triggeredBy: string | null;
  ok: boolean;
  error: string | null;
  matchedRows: number | null;
  unmatchedRows: number | null;
  unlistedSkus: number | null;
  rowsChanged: number | null;
  cellsWritten: number | null;
  createdAt: string;
};

export type SheetSyncStatus = {
  state: 'off' | 'misconfigured' | 'ready';
  configError: string | null;
  spreadsheetUrl: string | null;
  spreadsheetTitle: string | null;
  tabName: string | null;
  lastRun: SheetRunInfo | null;
  lastSuccessAt: string | null;
  pendingCount: number;
  oldestPendingAt: string | null;
};

type RunRow = {
  kind: string; trigger: string; triggered_by: string | null; ok: boolean; error: string | null;
  matched_rows: number | null; unmatched_rows: number | null; unlisted_skus: number | null;
  rows_changed: number | null; cells_written: number | null; created_at: string;
  spreadsheet_title: string | null;
};

export async function getSheetSyncStatus(): Promise<SheetSyncStatus> {
  const state = getSheetsConfig();
  if (state.status === 'off') {
    return {
      state: 'off', configError: null, spreadsheetUrl: null, spreadsheetTitle: null, tabName: null,
      lastRun: null, lastSuccessAt: null, pendingCount: 0, oldestPendingAt: null,
    };
  }

  await ensureSchema();
  const sql = getDb();
  const spreadsheetId = state.status === 'ready' ? state.config.spreadsheetId : state.spreadsheetId;
  const tabName = state.status === 'ready' ? state.config.tabName : state.tabName;

  // Runs against a different spreadsheet (staging, before cutover) are not
  // this sheet's history.
  const [runs, success, title, pending] = await Promise.all([
    sql`
      SELECT kind, trigger, triggered_by, ok, error, matched_rows, unmatched_rows, unlisted_skus,
             rows_changed, cells_written, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at, spreadsheet_title
      FROM sheet_sync_runs
      WHERE spreadsheet_id IS NOT DISTINCT FROM ${spreadsheetId}
      ORDER BY created_at DESC LIMIT 1
    `,
    sql`
      SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at FROM sheet_sync_runs
      WHERE ok AND spreadsheet_id IS NOT DISTINCT FROM ${spreadsheetId}
      ORDER BY created_at DESC LIMIT 1
    `,
    sql`
      SELECT spreadsheet_title FROM sheet_sync_runs
      WHERE spreadsheet_title IS NOT NULL AND spreadsheet_id IS NOT DISTINCT FROM ${spreadsheetId}
      ORDER BY created_at DESC LIMIT 1
    `,
    sql`
      SELECT COUNT(*)::int AS n,
             to_char(MIN(queued_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS oldest
      FROM sheet_sync_pending
    `,
  ]) as [RunRow[], Array<{ created_at: string }>, Array<{ spreadsheet_title: string }>, Array<{ n: number; oldest: string | null }>];

  const r = runs[0];
  return {
    state: state.status,
    configError: state.status === 'misconfigured' ? state.error : null,
    spreadsheetUrl: spreadsheetId ? spreadsheetUrl(spreadsheetId) : null,
    spreadsheetTitle: title[0]?.spreadsheet_title ?? null,
    tabName,
    lastRun: r ? {
      kind: r.kind, trigger: r.trigger, triggeredBy: r.triggered_by, ok: r.ok, error: r.error,
      matchedRows: r.matched_rows, unmatchedRows: r.unmatched_rows, unlistedSkus: r.unlisted_skus,
      rowsChanged: r.rows_changed, cellsWritten: r.cells_written, createdAt: r.created_at,
    } : null,
    lastSuccessAt: success[0]?.created_at ?? null,
    pendingCount: pending[0]?.n ?? 0,
    oldestPendingAt: pending[0]?.oldest ?? null,
  };
}
