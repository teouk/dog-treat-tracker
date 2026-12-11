'use client';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import Login from '@/components/Login';
import AppHeader, { PageSpinner } from '@/components/AppHeader';
import GroupNameEditor from '@/components/GroupNameEditor';
import BulkReceiveModal from '@/components/BulkReceiveModal';
import SettingsDialog from '@/components/SettingsDialog';
import StockAdjuster, { type DepoSave } from '@/components/StockAdjuster';
import OpsBar, { StaleWarning, type ChannelPill } from '@/components/OpsBar';
import type { MenuItem } from '@/components/Menu';
import Toast, { type Notice, type NoticeTone } from '@/components/Toast';
import {
  IconChevron, IconCollapse, IconExpand, IconExternal, IconEyeOff, IconLayers, IconPencil,
  IconRefresh, IconSearch, IconSettings, IconSortAsc, IconSortDesc, IconX, Spinner,
} from '@/components/Icons';
import {
  type InventoryItem, type Channel, type StatusFilter, type Status, type ProductGroup,
  LOW_STOCK_THRESHOLD, statusOf, totalStock, buildGroups,
} from '@/lib/inventory-view';
import { count, formatWhen, plural } from '@/lib/format';
import { displayName } from '@/lib/product-name';
import { useNow } from '@/lib/use-now';

type SortKey = 'priority' | 'name-asc' | 'name-desc' | 'stock-asc' | 'stock-desc';

/** GET /api/sheets/status — see src/lib/sheets/sync.ts. */
type SheetStatus = {
  state: 'off' | 'misconfigured' | 'ready';
  configError: string | null;
  spreadsheetUrl: string | null;
  spreadsheetTitle: string | null;
  tabName?: string | null;
  lastRun: { ok: boolean; error: string | null; createdAt: string } | null;
  lastSuccessAt: string | null;
  pendingCount: number;
  oldestPendingAt: string | null;
};

/** Queued edits older than this mean the background write is stuck. */
const SHEET_PENDING_WARN_MS = 60_000;

const SORTS: Array<{ key: SortKey; label: string }> = [
  { key: 'priority', label: 'Priority (low first)' },
  { key: 'name-asc', label: 'Name A–Z' },
  { key: 'name-desc', label: 'Name Z–A' },
  { key: 'stock-asc', label: 'Stock low–high' },
  { key: 'stock-desc', label: 'Stock high–low' },
];

const SORT_STORAGE_KEY = 'inv.sort';

/** The sort chosen last time on this device, or Priority. */
function storedSort(): SortKey {
  try {
    const v = window.localStorage.getItem(SORT_STORAGE_KEY);
    if (SORTS.some(s => s.key === v)) return v as SortKey;
  } catch {
    // No storage (private window, server render): use the default.
  }
  return 'priority';
}

/**
 * Priority order: what needs action first. Low stock is the reorder list, so
 * it leads (lowest first); healthy stock follows; out of stock goes last —
 * by default it is hidden altogether.
 */
const RANK: Record<Status, number> = { low: 0, in: 1, out: 2 };
const rankOf = (i: InventoryItem) => RANK[statusOf(totalStock(i))];

function byPriority(a: InventoryItem, b: InventoryItem) {
  const ra = rankOf(a), rb = rankOf(b);
  if (ra !== rb) return ra - rb;
  return ra === RANK.low ? totalStock(a) - totalStock(b) : 0;
}

type StepResult = { message: string; short: string };
type ChannelKey = ChannelPill['key'];

/** Muted zero: present, but quieter than any real stock figure. */
const ZERO = 'text-ink-3 opacity-50';

const STATUS_STYLES: Record<Status, { text: string; bg: string; tint: string; label: string }> = {
  in:  { text: 'text-ok',  bg: 'bg-ok',  tint: 'bg-[color-mix(in_oklab,var(--ok)_13%,transparent)]',  label: 'In stock' },
  low: { text: 'text-low', bg: 'bg-low', tint: 'bg-[color-mix(in_oklab,var(--low)_14%,transparent)]', label: 'Low' },
  out: { text: 'text-out', bg: 'bg-out', tint: 'bg-[color-mix(in_oklab,var(--out)_14%,transparent)]', label: 'Out' },
};

function StatusPill({ status }: { status: Status }) {
  const s = STATUS_STYLES[status];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs font-semibold ${s.text} ${s.tint}`}>
      <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${s.bg}`} />
      {s.label}
    </span>
  );
}

/**
 * Identity of the current inventory data. Figures only flash when this
 * changes, so a save or sync lights up what moved while filtering, sorting
 * or expanding (which also change the numbers a row shows) stays still.
 */
const DataVersion = createContext<unknown>(null);

/**
 * A figure that briefly lights up when the stock behind it changes, so the
 * result of a save or a sync is visible where it landed rather than only in
 * a toast.
 */
function Flash({ value, className = '' }: { value: number; className?: string }) {
  const version = useContext(DataVersion);
  const ref = useRef<HTMLSpanElement>(null);
  const prev = useRef({ value, version });
  useEffect(() => {
    const was = prev.current;
    prev.current = { value, version };
    if (was.value === value || was.version === version) return;
    ref.current?.animate(
      [
        { backgroundColor: 'color-mix(in oklab, var(--kraft) 38%, transparent)' },
        { backgroundColor: 'transparent' },
      ],
      { duration: 1400, easing: 'ease-out' },
    );
  }, [value, version]);
  return <span ref={ref} className={`-mx-1 rounded px-1 ${className}`}>{count(value)}</span>;
}

/** A read-only channel figure: crisp when there is stock, muted at zero. */
function Num({ value }: { value: number }) {
  return (
    <span className={`text-sm ${value === 0 ? ZERO : 'font-medium text-ink'}`}>
      <Flash value={value} />
    </span>
  );
}

export default function InventoryDashboard() {
  const { status: authStatus } = useSession();
  const now = useNow();
  const [inventory, setInventory] = useState<InventoryItem[]>([]);
  const [fetching, setFetching] = useState(true);
  const [amazonLoading, setAmazonLoading] = useState(false);
  const [fullSyncLoading, setFullSyncLoading] = useState(false);
  const [shopifyLoading, setShopifyLoading] = useState(false);
  const [ebayLoading, setEbayLoading] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [channel, setChannel] = useState<Channel>('all');
  const [sort, setSort] = useState<SortKey>(storedSort);
  // On by default every visit: the page opens on stock that needs action.
  const [hideOut, setHideOut] = useState(true);
  const [shopifyConnected, setShopifyConnected] = useState(false);
  const [ebayConnected, setEbayConnected] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showReceive, setShowReceive] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [deductAmazon, setDeductAmazon] = useState(true);
  const [sheetStatus, setSheetStatus] = useState<SheetStatus | null>(null);
  const [sheetLoading, setSheetLoading] = useState(false);
  /** The last manual sync error per channel, shown on its pill until a sync succeeds. */
  const [syncErrors, setSyncErrors] = useState<Partial<Record<ChannelKey, string>>>({});
  /** Progress of a Sync all run; `pending` are the channels still to go. */
  const [syncAllRun, setSyncAllRun] = useState<{ label: string; step: number; total: number; pending: ChannelKey[] } | null>(null);
  const [editNotice, setEditNotice] = useState<Notice | null>(null);

  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The DEPO save the Undo button and ⌘Z would reverse. */
  const undoable = useRef<DepoSave | null>(null);
  const sheetTimers = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const searchRef = useRef<HTMLInputElement>(null);

  // The filter bar is sticky and its height changes as it wraps; the table
  // header pins directly beneath it, so measure rather than guess.
  const filtersRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = filtersRef.current;
    if (!el) return;
    const apply = () =>
      document.documentElement.style.setProperty('--filters-h', `${el.offsetHeight}px`);
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => observer.disconnect();
  }, [authStatus]);

  // "/" jumps to search from anywhere that isn't already a text field.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      e.preventDefault();
      searchRef.current?.focus();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    let cancelled = false;

    (async () => {
      try {
        const [invRes, shopRes, ebayRes, setRes] = await Promise.all([
          fetch('/api/inventory'),
          fetch('/api/shopify/status'),
          fetch('/api/ebay/status'),
          fetch('/api/settings'),
        ]);
        if (cancelled) return;
        const inv = await invRes.json();
        if (Array.isArray(inv)) setInventory(inv);
        const shop = await shopRes.json().catch(() => ({}));
        setShopifyConnected(!!shop.connected);
        const ebay = await ebayRes.json().catch(() => ({}));
        setEbayConnected(!!ebay.connected);
        const settings = await setRes.json().catch(() => ({}));
        if (typeof settings.deductOutboundAmazon === 'boolean') {
          setDeductAmazon(settings.deductOutboundAmazon);
        }
        // Separate from the batch above: the sheet segment is optional and
        // must never hold up or break the inventory load.
        void fetchSheetStatus();
      } finally {
        if (!cancelled) setFetching(false);
      }
    })();

    return () => { cancelled = true; };
  }, [authStatus]);

  async function fetchInventory() {
    const res = await fetch('/api/inventory');
    const data = await res.json();
    if (Array.isArray(data)) setInventory(data);
  }

  async function fetchSheetStatus() {
    const res = await fetch('/api/sheets/status').catch(() => null);
    if (!res?.ok) return;
    const data = (await res.json().catch(() => null)) as SheetStatus | null;
    if (data && typeof data.state === 'string') setSheetStatus(data);
  }

  /**
   * The sheet is written in the background after a stock change (a short
   * debounce, then the write), so look again a few times rather than once.
   */
  function refreshSheetStatusSoon() {
    if (!sheetStatus || sheetStatus.state === 'off') return;
    sheetTimers.current.forEach(clearTimeout);
    sheetTimers.current = [3000, 7000, 15000].map(ms => setTimeout(() => void fetchSheetStatus(), ms));
  }

  useEffect(() => () => sheetTimers.current.forEach(clearTimeout), []);

  function setSyncError(key: ChannelKey, error: string | null) {
    setSyncErrors(prev => {
      const next = { ...prev };
      if (error) next[key] = error;
      else delete next[key];
      return next;
    });
  }

  /**
   * Run one channel's sync and record how it went on that channel's pill.
   * Throws on failure, with the message to show.
   */
  async function runStep(key: ChannelKey, setBusy: (b: boolean) => void, core: () => Promise<StepResult>) {
    setBusy(true);
    try {
      const result = await core();
      setSyncError(key, null);
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Sync failed';
      setSyncError(key, message);
      throw new Error(message);
    } finally {
      setBusy(false);
    }
  }

  /** A full reconciliation of the Google Sheet, awaited. */
  async function sheetSyncCore(): Promise<StepResult> {
    try {
      const res = await fetch('/api/sheets/sync', { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (res.status === 202) {
        return {
          message: body.reason ? `Sheet: ${body.reason}` : 'Sheet sync queued',
          short: 'Sheet queued',
        };
      }
      if (!res.ok) throw new Error(body.error || 'Sheet sync failed');
      const bits = [`${body.cellsWritten || 0} cells in ${body.rowsChanged || 0} rows`];
      if (body.unmatchedRows) bits.push(`${body.unmatchedRows} unmatched`);
      if (body.unlistedSkus) bits.push(`${body.unlistedSkus} stocked SKUs not in the sheet`);
      if (body.outsideValuation) bits.push(`${body.outsideValuation} rows outside valuation`);
      return {
        message: `Sheet updated — ${bits.join(' · ')}`,
        short: `Sheet ${body.cellsWritten || 0} cells`,
      };
    } finally {
      await fetchSheetStatus();
    }
  }

  /** "Sync Google Sheet" in the sync menu. */
  async function triggerSheetSync() {
    progress('Writing stock to the Google Sheet…');
    try {
      const r = await runStep('sheet', setSheetLoading, sheetSyncCore);
      flash(r.message, 8000);
    } catch (e) {
      flash((e as Error).message, 15000, 'error');
    }
  }

  /** An in-flight message that stays until the work finishes. */
  function progress(text: string) {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice({ text, tone: 'working' });
  }

  /** A result message that clears itself; a newer message cancels the old timer. */
  function flash(text: string, ms = 4500, tone: NoticeTone = 'done') {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice({ text, tone });
    noticeTimer.current = setTimeout(() => setNotice(null), ms);
  }

  /**
   * Refresh Amazon stock levels — the everyday action behind the Amazon button.
   *
   * One call to /api/sync, which reads FBA quantities straight from the
   * inventory summaries API: two requests for the current catalogue, a couple
   * of seconds end to end.
   *
   * This deliberately does *not* touch listings, ASINs or variation families.
   * Those come from a report Amazon builds on its own schedule, which is what
   * made the old button appear to hang for minutes; they change rarely and are
   * handled by the full refresh and the nightly cron instead.
   */
  async function amazonStockCore(skipSheet: boolean): Promise<StepResult> {
    const res = await fetch(skipSheet ? '/api/sync?sheet=skip' : '/api/sync');
    const body = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new Error(
        body.error === 'NO_SKUS'
          ? 'No Amazon SKUs known yet — run a Full refresh first.'
          : body.message || body.error || 'Sync failed'
      );
    }

    await fetchInventory();
    if (!skipSheet) refreshSheetStatusSoon();
    const seconds = ((body.elapsedMs || 0) / 1000).toFixed(1);
    const bits = [`${body.updated || 0} SKUs in ${seconds}s`];
    if (body.failedBatches) bits.push(`${body.failedBatches} batch(es) failed`);
    return { message: `Amazon stock refreshed — ${bits.join(', ')}`, short: `FBA ${body.updated || 0} SKUs` };
  }

  async function runAmazonStockRefresh() {
    progress('Refreshing Amazon stock…');
    try {
      flash((await runStep('amazon', setAmazonLoading, () => amazonStockCore(false))).message);
    } catch (e) {
      flash((e as Error).message, 15000, 'error');
    }
  }

  /**
   * Drive the comprehensive Amazon sync to completion.
   *
   * The server does as much as fits in one invocation and hands back a
   * token; we keep calling with it until the sync reports done. The cap is
   * a safety net against an unexpected server-side loop, not an expected
   * outcome.
   *
   * The first stage waits on a report Amazon queues its own side, so this can
   * legitimately run for several minutes and the tab has to stay open. It is a
   * secondary action for that reason — use it when listings or variations have
   * changed, not to check stock.
   */
  async function runAmazonSync({ fresh = false }: { fresh?: boolean } = {}) {
    setFullSyncLoading(true);
    progress(
      fresh
        ? 'Building a brand-new Amazon listings report — this can take a few minutes…'
        : 'Starting full Amazon refresh…'
    );

    try {
      let token = '';
      let done = false;

      for (let step = 0; step < 40 && !done; step++) {
        const url = token
          ? `/api/sync/amazon?token=${encodeURIComponent(token)}`
          : `/api/sync/amazon${fresh ? '?fresh=1' : ''}`;
        const res = await fetch(url);
        const body = await res.json().catch(() => ({}));

        if (!res.ok) throw new Error(body.error || 'Sync failed');

        if (body.done) {
          done = true;
          await fetchInventory();
          refreshSheetStatusSoon();
          const c = body.counters || {};
          const bits = [
            `${c.listings || 0} listings`,
            `${c.fbaUpdated || 0} FBA SKUs`,
          ];
          if (c.variationFamilies) bits.push(`${c.variationFamilies} variation families`);
          if (c.unitsDeducted) bits.push(`${c.unitsDeducted} units sent to Amazon deducted`);
          flash(`Sync complete — ${bits.join(', ')}`, 7000);
        } else {
          token = body.token || token;
          progress(body.progress || 'Working…');
        }
      }

      if (!done) flash('Sync did not finish. Run it again to resume.', 6000, 'error');
      else setSyncError('amazon', null);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Sync failed';
      setSyncError('amazon', `Full refresh: ${message}`);
      flash(message, 15000, 'error');
    }

    setFullSyncLoading(false);
  }

  async function shopifyCore(skipSheet: boolean): Promise<StepResult> {
    const res = await fetch(skipSheet ? '/api/sync/shopify?sheet=skip' : '/api/sync/shopify');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Sync failed');
    await fetchInventory();
    if (!skipSheet) refreshSheetStatusSoon();
    return {
      message: `Synced ${body.upserted || 0} variants across ${body.grouped || 0} products`,
      short: `Shopify ${body.upserted || 0} variants`,
    };
  }

  async function triggerShopifySync() {
    progress('Syncing Shopify…');
    try {
      flash((await runStep('shopify', setShopifyLoading, () => shopifyCore(false))).message);
    } catch (e) {
      flash((e as Error).message, 5000, 'error');
    }
  }

  async function ebayCore(skipSheet: boolean): Promise<StepResult> {
    const res = await fetch(skipSheet ? '/api/sync/ebay?sheet=skip' : '/api/sync/ebay');
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || body.error || 'Sync failed');
    await fetchInventory();
    if (!skipSheet) refreshSheetStatusSoon();

    const bits = [`${body.matched || 0} matched`];
    if (body.unmatchedCount) bits.push(`${body.unmatchedCount} unmatched`);
    if (body.duplicateCount) bits.push(`${body.duplicateCount} on multiple listings`);
    if (body.clearedStale) bits.push(`${body.clearedStale} cleared`);

    if (body.duplicates?.length) {
      console.warn(
        `[ebay] ${body.duplicates.length} SKU(s) are listed more than once. eBay sells ` +
        'from each listing independently, so these quantities are sums and may oversell:'
      );
      console.table(body.duplicates);
    }

    // The unmatched list is the working document for relabelling listings in
    // eBay, and is far too long to read in a toast.
    if (body.unmatched?.length) {
      console.table(body.unmatched);
      console.info('[ebay] full unmatched list logged above — see docs/ebay-sync.md');
    }

    return {
      message: `eBay: ${bits.join(', ')} of ${body.listingsReturned || 0} listings`,
      short: `eBay ${body.matched || 0} matched`,
    };
  }

  async function triggerEbaySync() {
    progress('Syncing eBay…');
    try {
      flash((await runStep('ebay', setEbayLoading, () => ebayCore(false))).message, 9000);
    } catch (e) {
      flash((e as Error).message, 15000, 'error');
    }
  }

  /**
   * Sync all: Amazon stock, Shopify, eBay, then one Google Sheet write.
   *
   * The channel calls carry `?sheet=skip` so none of them schedules its own
   * sheet sync; the single awaited sheet step at the end sees all of them.
   * Like the daily cron, a failing step does not stop the ones after it.
   */
  async function syncAll() {
    const steps: Array<{ key: ChannelKey; label: string; setBusy: (b: boolean) => void; core: () => Promise<StepResult> }> = [
      { key: 'amazon', label: 'Amazon', setBusy: setAmazonLoading, core: () => amazonStockCore(true) },
    ];
    if (shopifyConnected) steps.push({ key: 'shopify', label: 'Shopify', setBusy: setShopifyLoading, core: () => shopifyCore(true) });
    if (ebayConnected) steps.push({ key: 'ebay', label: 'eBay', setBusy: setEbayLoading, core: () => ebayCore(true) });
    if (sheetStatus?.state === 'ready') steps.push({ key: 'sheet', label: 'Sheet', setBusy: setSheetLoading, core: sheetSyncCore });

    const done: string[] = [];
    const failed: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      setSyncAllRun({ label: step.label, step: i + 1, total: steps.length, pending: steps.slice(i + 1).map(s => s.key) });
      progress(`Syncing ${step.label}… (${i + 1} of ${steps.length})`);
      try {
        done.push((await runStep(step.key, step.setBusy, step.core)).short);
      } catch (e) {
        failed.push(`${step.label}: ${(e as Error).message}`);
      }
    }
    setSyncAllRun(null);

    if (failed.length === 0) flash(`All synced — ${done.join(' · ')}`, 8000);
    else flash(`Synced ${done.length} of ${steps.length}. ${failed.join(' · ')}`, 15000, 'error');
  }

  // Confirmation happens in the settings dialog before either of these runs.
  async function disconnectEbay() {
    await fetch('/api/ebay/disconnect', { method: 'POST' });
    setEbayConnected(false);
    flash('eBay disconnected');
  }

  async function disconnectShopify() {
    await fetch('/api/shopify/disconnect', { method: 'POST' });
    setShopifyConnected(false);
    flash('Shopify disconnected');
  }

  async function saveDeduction(enabled: boolean) {
    const previous = deductAmazon;
    setDeductAmazon(enabled);
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deductOutboundAmazon: enabled }),
    }).catch(() => null);
    if (!res?.ok) {
      setDeductAmazon(previous);
      throw new Error('Settings did not save');
    }
  }

  function applyStock(sku: string, next: number) {
    setInventory(prev => prev.map(i => (i.sku === sku ? { ...i, shop_stock: next } : i)));
    refreshSheetStatusSoon();
  }

  /** The DEPO toast: its own slot, so it never replaces a running sync's progress. */
  function showEdit(n: Notice, ms: number) {
    if (editTimer.current) clearTimeout(editTimer.current);
    setEditNotice(n);
    editTimer.current = setTimeout(() => {
      setEditNotice(null);
      undoable.current = null;
    }, ms);
  }

  function dismissEdit() {
    if (editTimer.current) clearTimeout(editTimer.current);
    setEditNotice(null);
    undoable.current = null;
  }

  const sheetReady = sheetStatus?.state === 'ready';

  /** After every DEPO save: what changed, and a way to take it back. */
  function onDepoSaved(save: DepoSave) {
    undoable.current = save;
    const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
    showEdit({
      text: `${save.sku} · DEPO ${count(save.before)} → ${count(save.after)}`,
      tone: 'done',
      detail: sheetReady ? 'Syncing to Sheet' : undefined,
      action: { label: 'Undo', onClick: () => void undoLast(), shortcut: mac ? '⌘Z' : 'Ctrl+Z' },
    }, 6000);
  }

  /**
   * Put the last saved DEPO figure back. Sent as an absolute set through the
   * same endpoint, so it is logged in History (reason "Undo") and queued for
   * the Google Sheet like any other edit.
   */
  async function undoLast() {
    const save = undoable.current;
    if (!save) return;
    undoable.current = null; // one undo per save, however fast the clicks
    showEdit({ text: `Undoing ${save.sku}…`, tone: 'working' }, 15000);
    try {
      const res = await fetch(`/api/inventory/${encodeURIComponent(save.sku)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shop_stock: save.before, reason: 'Undo' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Undo failed');
      applyStock(save.sku, Number(data.shop_stock));
      showEdit({
        text: `Undone: ${save.sku} · DEPO back to ${count(Number(data.shop_stock))}`,
        tone: 'done',
        detail: sheetReady ? 'Syncing to Sheet' : undefined,
      }, 4000);
    } catch (e) {
      showEdit({ text: `${save.sku}: ${e instanceof Error ? e.message : 'Undo failed'}`, tone: 'error' }, 10000);
    }
  }

  // ⌘Z / Ctrl+Z undoes the last DEPO save while its toast is showing, unless
  // the cursor is in a field with typing to undo. Enter moves focus to the
  // next DEPO cell, so an untouched DEPO cell does not count.
  useEffect(() => {
    if (!editNotice?.action) return;
    function onKey(e: KeyboardEvent) {
      if (e.key.toLowerCase() !== 'z' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      const idleDepoCell = !!t?.hasAttribute('data-depo-input') && !t.hasAttribute('data-depo-edited');
      if (t && !idleDepoCell && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return;
      e.preventDefault();
      editNotice?.action?.onClick();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editNotice]);

  function chooseSort(next: SortKey) {
    setSort(next);
    try {
      window.localStorage.setItem(SORT_STORAGE_KEY, next);
    } catch {
      // Not remembered on this device; the choice still applies now.
    }
  }

  function applyGroupName(groupKey: string, name: string, isOverride: boolean) {
    setInventory(prev => prev.map(i =>
      i.group_key === groupKey
        ? { ...i, group_name: name || i.group_name, group_name_is_override: isOverride }
        : i
    ));
    if (!isOverride) fetchInventory();
  }

  function toggle(key: string) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const channelItems = useMemo(() => {
    if (channel === 'amazon') return inventory.filter(i => i.on_amazon !== false);
    if (channel === 'shopify') return inventory.filter(i => i.on_shopify === true);
    if (channel === 'ebay') return inventory.filter(i => i.on_ebay === true);
    return inventory;
  }, [inventory, channel]);

  const allGroups = useMemo(() => buildGroups(channelItems), [channelItems]);

  /**
   * Each family as a whole, before any filter: a filtered family still renders
   * as one, and its "2 out" chip survives out-of-stock SKUs being hidden.
   */
  const family = useMemo(
    () => new Map(allGroups.map(g => [g.key, { size: g.items.length, out: g.outCount, low: g.lowCount }])),
    [allGroups]
  );

  /**
   * Counted per SKU, not per product. A family that is healthy in total can
   * still have a variation at zero, and that variation is what needs
   * reordering — counting families hid it behind the family total.
   */
  const stats = useMemo(() => {
    let inStock = 0, low = 0, out = 0;
    for (const item of channelItems) {
      const s = statusOf(totalStock(item));
      if (s === 'out') out++;
      else if (s === 'low') low++;
      else inStock++;
    }
    return { products: allGroups.length, skus: channelItems.length, inStock, low, out };
  }, [allGroups, channelItems]);

  const query = searchQuery.trim().toLowerCase();
  const searching = query !== '';
  /** A search or a status tile: matching variations are shown, so families open. */
  const filtering = searching || statusFilter !== 'all';
  /**
   * Out-of-stock SKUs are left out of the All view by default. A search always
   * looks through them — someone looking up a SKU to restock must never be told
   * it does not exist — and the Out of stock tile shows nothing else.
   */
  const hidingOut = hideOut && statusFilter === 'all' && !searching;

  const { groups, skuCount, outMatches, otherStatusMatches } = useMemo(() => {
    const matches = (i: InventoryItem) =>
      !query ||
      i.group_name.toLowerCase().includes(query) ||
      i.sku.toLowerCase().includes(query) ||
      (i.variant_label || '').toLowerCase().includes(query) ||
      (i.product_name || '').toLowerCase().includes(query);

    // Filter SKUs first, then group what is left: a search for "15cm" or the
    // Out of stock filter shows just the matching variations of each family.
    const visible = channelItems.filter(i => {
      const s = statusOf(totalStock(i));
      if (statusFilter !== 'all' && s !== statusFilter) return false;
      if (hidingOut && s === 'out') return false;
      return matches(i);
    });

    const list = buildGroups(visible);
    const name = new Map(list.map(g => [g.key, displayName(g.name)]));
    const byName = (a: ProductGroup, b: ProductGroup) =>
      (name.get(a.key) || '').localeCompare(name.get(b.key) || '');
    const byStock = (a: InventoryItem, b: InventoryItem) => totalStock(a) - totalStock(b);
    switch (sort) {
      case 'priority': {
        const rank = new Map(list.map(g => [g.key, Math.min(...g.items.map(rankOf))]));
        // Within the low band, the family with the emptiest low SKU leads. Its
        // out-of-stock SKUs (total 0) belong to the out band and don't count.
        const lowest = new Map(list.map(g => [
          g.key,
          Math.min(...g.items.filter(i => rankOf(i) === RANK.low).map(totalStock)),
        ]));
        list.sort((a, b) =>
          rank.get(a.key)! - rank.get(b.key)! ||
          (rank.get(a.key) === RANK.low ? lowest.get(a.key)! - lowest.get(b.key)! : 0) ||
          byName(a, b));
        for (const g of list) g.items.sort(byPriority);
        break;
      }
      case 'name-asc':
        list.sort(byName);
        break;
      case 'name-desc':
        list.sort((a, b) => byName(b, a));
        break;
      case 'stock-asc':
        list.sort((a, b) => a.total - b.total || a.name.localeCompare(b.name));
        for (const g of list) g.items.sort(byStock);
        break;
      case 'stock-desc':
        list.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
        for (const g of list) g.items.sort((a, b) => byStock(b, a));
        break;
    }
    return {
      groups: list,
      skuCount: visible.length,
      outMatches: searching ? visible.filter(i => statusOf(totalStock(i)) === 'out').length : 0,
      // A tile can hide what a search is looking for; say so in the empty state.
      otherStatusMatches: searching && statusFilter !== 'all' && visible.length === 0
        ? channelItems.filter(matches).length
        : 0,
    };
  }, [channelItems, statusFilter, hidingOut, query, searching, sort]);

  const families = groups.filter(g => (family.get(g.key)?.size || 0) > 1);
  const allExpanded = families.length > 0 && families.every(g => expanded.has(g.key));

  const lastSync = useMemo(() => {
    const latest = (field: 'last_sync_at' | 'shopify_synced_at' | 'ebay_synced_at') => {
      const times = inventory
        .map(i => i[field])
        .filter((d): d is string => !!d)
        .map(d => new Date(d).getTime());
      return times.length ? new Date(Math.max(...times)) : null;
    };
    return {
      amazon: latest('last_sync_at'),
      shopify: latest('shopify_synced_at'),
      ebay: latest('ebay_synced_at'),
    };
  }, [inventory]);

  /**
   * Days since any Amazon figure last moved, once that is long enough to mean
   * the nightly sync is broken. The cron runs daily, so two days without a
   * write is never normal. Without this, stock froze for over two months with
   * nothing on screen but a small date nobody reads.
   */
  const amazonStaleDays = useMemo(() => {
    if (!lastSync.amazon) return null;
    const days = Math.floor((now - lastSync.amazon.getTime()) / 86_400_000);
    return days >= 2 ? days : null;
  }, [lastSync, now]);

  if (authStatus === 'loading') return <PageSpinner />;
  if (authStatus === 'unauthenticated') return <Login />;

  // FBA and DEPO are the two inputs to Total, so they show on every tab —
  // hiding them on the Shopify tab left a Total with no visible source.
  // The Shopify column is informational and hidden on the Amazon tab.
  const showShopify = channel === 'all' || channel === 'shopify';
  const showEbay = channel === 'all' || channel === 'ebay';
  // Product, FBA, DEPO, Total, Status, plus Shopify and eBay when shown.
  const colSpan = 5 + (showShopify ? 1 : 0) + (showEbay ? 1 : 0);

  const channelTabs: Array<{ key: Channel; label: string; short: string }> = [
    { key: 'all', label: 'All channels', short: 'All' },
    { key: 'amazon', label: 'Amazon', short: 'Amazon' },
    { key: 'shopify', label: 'Shopify', short: 'Shopify' },
    { key: 'ebay', label: 'eBay', short: 'eBay' },
  ];

  const anyAmazonBusy = amazonLoading || fullSyncLoading;
  const anyBusy = anyAmazonBusy || shopifyLoading || ebayLoading || sheetLoading || !!syncAllRun;
  const queued = (key: ChannelKey) => !!syncAllRun?.pending.includes(key);
  const failed = (key: ChannelKey, label: string) =>
    syncErrors[key] ? { tone: 'error' as const, short: 'Failed', detail: `${label} failed: ${syncErrors[key]}` } : null;

  const pills: ChannelPill[] = [
    {
      key: 'amazon',
      name: 'FBA',
      fullName: 'Amazon FBA stock',
      connected: true,
      lastSync: lastSync.amazon,
      busy: anyAmazonBusy,
      queued: queued('amazon'),
      issue: failed('amazon', 'The last sync')
        ?? (amazonStaleDays !== null
          ? {
              tone: 'error',
              short: `${amazonStaleDays} days old`,
              detail: `No update for ${amazonStaleDays} days, so the nightly sync is failing. Sync all shows why.`,
            }
          : null),
      notes: ['Refreshed automatically every morning. The full refresh (listings, variations, inbound shipments) is in the Sync all menu.'],
    },
    {
      key: 'shopify',
      name: 'Shopify',
      fullName: 'Shopify stock',
      connected: shopifyConnected,
      installHref: '/api/shopify/install',
      lastSync: lastSync.shopify,
      busy: shopifyLoading,
      queued: queued('shopify'),
      issue: failed('shopify', 'The last sync'),
    },
    {
      key: 'ebay',
      name: 'eBay',
      fullName: 'eBay stock',
      connected: ebayConnected,
      installHref: '/api/ebay/install',
      lastSync: lastSync.ebay,
      busy: ebayLoading,
      queued: queued('ebay'),
      issue: failed('ebay', 'The last sync'),
    },
  ];

  // Shown only once the sheet sync is switched on (GOOGLE_SHEETS_SYNC_ENABLED).
  if (sheetStatus && sheetStatus.state !== 'off') {
    const lastRun = sheetStatus.lastRun;
    const pendingAge = sheetStatus.oldestPendingAt
      ? now - new Date(sheetStatus.oldestPendingAt).getTime()
      : 0;
    const title = sheetStatus.spreadsheetTitle;
    const notes: string[] = [];
    if (title) notes.push(`${title}${sheetStatus.tabName ? ` › ${sheetStatus.tabName}` : ''}`);
    if (sheetStatus.pendingCount > 0 && pendingAge <= SHEET_PENDING_WARN_MS) {
      notes.push(`${plural(sheetStatus.pendingCount, 'DEPO edit')} being written now.`);
    }
    notes.push('DEPO edits and deliveries reach the sheet within seconds; Sync all rewrites it in full.');

    pills.push({
      key: 'sheet',
      name: 'Sheet',
      fullName: 'Google Sheet',
      connected: true,
      lastSync: sheetStatus.lastSuccessAt ? new Date(sheetStatus.lastSuccessAt) : null,
      busy: sheetLoading,
      queued: queued('sheet'),
      // Staging and production differ only by spreadsheet, so its title is the tell.
      badge: title && /staging/i.test(title) ? 'STAGING' : null,
      issue: sheetStatus.configError
        ? { tone: 'error', short: 'Not set up', detail: sheetStatus.configError }
        : failed('sheet', 'The last write')
          ?? (lastRun && !lastRun.ok
            ? {
                tone: 'error',
                short: 'Failed',
                detail: `The last write failed ${formatWhen(new Date(lastRun.createdAt), new Date(now))}${lastRun.error ? `: ${lastRun.error}` : '.'}`,
              }
            : sheetStatus.pendingCount > 0 && pendingAge > SHEET_PENDING_WARN_MS
              ? {
                  tone: 'warn',
                  short: `${count(sheetStatus.pendingCount)} waiting`,
                  detail: `${plural(sheetStatus.pendingCount, 'DEPO edit')} have not reached the sheet yet. Choose Sync Google Sheet to write them now.`,
                }
              : null),
      notes,
      link: sheetStatus.spreadsheetUrl
        ? { href: sheetStatus.spreadsheetUrl, label: 'Open the Google Sheet' }
        : undefined,
    });
  }

  const syncSteps = ['Amazon', shopifyConnected && 'Shopify', ebayConnected && 'eBay', sheetReady && 'the Google Sheet']
    .filter(Boolean) as string[];

  const menuItems: MenuItem[] = [
    {
      kind: 'action', key: 'amazon', label: 'Sync Amazon FBA', hint: 'Stock levels · a few seconds',
      icon: <IconRefresh size={15} />, busy: anyAmazonBusy, disabled: !!syncAllRun,
      onSelect: () => void runAmazonStockRefresh(),
    },
    {
      kind: 'action', key: 'amazon-full', label: 'Amazon full refresh',
      hint: 'Listings, variations and inbound shipments. Shift-click for a brand-new report (minutes).',
      icon: <IconLayers size={15} />, busy: fullSyncLoading, disabled: anyAmazonBusy || !!syncAllRun,
      onSelect: e => void runAmazonSync({ fresh: e.shiftKey }),
    },
    shopifyConnected
      ? { kind: 'action', key: 'shopify', label: 'Sync Shopify', icon: <IconRefresh size={15} />, busy: shopifyLoading, disabled: !!syncAllRun, onSelect: () => void triggerShopifySync() }
      : { kind: 'link', key: 'shopify', label: 'Connect Shopify', icon: <IconExternal size={15} />, href: '/api/shopify/install' },
    ebayConnected
      ? { kind: 'action', key: 'ebay', label: 'Sync eBay', icon: <IconRefresh size={15} />, busy: ebayLoading, disabled: !!syncAllRun, onSelect: () => void triggerEbaySync() }
      : { kind: 'link', key: 'ebay', label: 'Connect eBay', icon: <IconExternal size={15} />, href: '/api/ebay/install' },
  ];
  if (sheetStatus && sheetStatus.state !== 'off') {
    menuItems.push({ kind: 'divider', key: 'sheet-divider' });
    menuItems.push({
      kind: 'action', key: 'sheet', label: 'Sync Google Sheet', hint: 'Write DEPO, Shopify and FBA figures now',
      icon: <IconRefresh size={15} />, busy: sheetLoading, disabled: !!syncAllRun || !sheetReady,
      onSelect: () => void triggerSheetSync(),
    });
    if (sheetStatus.spreadsheetUrl) {
      menuItems.push({
        kind: 'link', key: 'sheet-open', label: 'Open Google Sheet', icon: <IconExternal size={15} />,
        href: sheetStatus.spreadsheetUrl, external: true,
      });
    }
  }

  const tiles: Array<{ key: StatusFilter; value: number; label: string; sub: string; text: string; bar: string }> = [
    {
      key: 'all', value: stats.skus, label: 'All SKUs',
      sub: hidingOut && stats.out > 0 ? `${count(stats.out)} out hidden` : plural(stats.products, 'product'),
      text: 'text-ink', bar: 'bg-kraft',
    },
    { key: 'in', value: stats.inStock, label: 'In stock', sub: `Over ${LOW_STOCK_THRESHOLD} units`, text: 'text-ok', bar: 'bg-ok' },
    { key: 'low', value: stats.low, label: 'Low stock', sub: `1–${LOW_STOCK_THRESHOLD} units`, text: 'text-low', bar: 'bg-low' },
    { key: 'out', value: stats.out, label: 'Out of stock', sub: 'No units left', text: 'text-out', bar: 'bg-out' },
  ];

  function clearFilters() {
    setSearchQuery('');
    setStatusFilter('all');
  }

  function sortBy(column: 'name' | 'stock') {
    if (column === 'name') chooseSort(sort === 'name-asc' ? 'name-desc' : 'name-asc');
    else chooseSort(sort === 'stock-asc' ? 'stock-desc' : 'stock-asc');
  }

  const statusLabel = tiles.find(t => t.key === statusFilter)?.label.toLowerCase();
  const empty: { message: string; actions: Array<{ label: string; onClick: () => void }> } | null = fetching
    ? null
    : allGroups.length === 0
      ? { message: 'No products yet. Run a full Amazon refresh or a Shopify sync to import the catalogue.', actions: [] }
      : otherStatusMatches > 0
        ? {
            message: `No ${statusLabel} matches for “${searchQuery.trim()}”, but ${
              otherStatusMatches === 1 ? '1 SKU in another status matches' : `${count(otherStatusMatches)} SKUs in other statuses match`
            }.`,
            actions: [{ label: 'Search all statuses', onClick: () => setStatusFilter('all') }],
          }
        : hidingOut && stats.out > 0 && !filtering
          ? {
              message: `All ${plural(stats.out, 'SKU')} here are out of stock.`,
              actions: [{ label: 'Show out of stock', onClick: () => setHideOut(false) }],
            }
          : { message: 'Nothing matches these filters.', actions: filtering ? [{ label: 'Clear filters', onClick: clearFilters }] : [] };

  const thBase = 'sticky top-[var(--filters-h,0px)] z-10 border-b border-line bg-raised px-3 py-2.5 align-bottom font-normal';

  return (
    <DataVersion.Provider value={inventory}>
    <div className="min-h-screen bg-canvas">
      <AppHeader
        actions={
          <button
            onClick={() => setShowSettings(true)}
            className="inline-flex h-9 items-center gap-2 rounded-md px-2.5 text-sm font-semibold text-ink-2 transition-colors hover:bg-raised hover:text-ink"
          >
            <IconSettings size={18} />
            <span className="hidden sm:inline">Settings</span>
          </button>
        }
      />

      <main className="mx-auto max-w-[1320px] px-4 pb-24 pt-5 sm:px-6">
        <h1 className="sr-only">Inventory</h1>

        <OpsBar
          channels={pills}
          now={now}
          menuItems={menuItems}
          onReceive={() => setShowReceive(true)}
          syncAll={{
            onClick: () => void syncAll(),
            disabled: anyBusy,
            running: syncAllRun,
            title: `Sync ${syncSteps.join(', then ')}${sheetReady ? ' once, after the channels' : ''}`,
          }}
        />

        {amazonStaleDays !== null && (
          <div className="mt-3"><StaleWarning days={amazonStaleDays} /></div>
        )}

        {/* Sticky on wider screens: overview, filters and sort stay in reach down a long list. */}
        <div ref={filtersRef} className="z-20 bg-canvas pb-3 pt-4 md:sticky md:top-0">
          <div
            role="group"
            aria-label="Filter by stock status"
            className="grid grid-cols-2 divide-line-soft overflow-hidden rounded-lg border border-line bg-surface max-sm:[&>*:nth-child(-n+2)]:border-b max-sm:[&>*:nth-child(-n+2)]:border-line-soft max-sm:[&>*:nth-child(odd)]:border-r max-sm:[&>*:nth-child(odd)]:border-line-soft sm:grid-cols-4 sm:divide-x"
          >
            {tiles.map(t => {
              const active = statusFilter === t.key;
              return (
                <button
                  key={t.key}
                  aria-pressed={active}
                  onClick={() => setStatusFilter(active && t.key !== 'all' ? 'all' : t.key)}
                  className={`relative flex items-center gap-3 px-4 py-2.5 text-left transition-colors ${
                    active ? 'bg-raised' : 'hover:bg-raised/60'
                  }`}
                >
                  <span className={`type-wide min-w-[2.5ch] text-2xl font-semibold leading-none ${t.text}`}>
                    {fetching ? '–' : count(t.value)}
                  </span>
                  <span className="min-w-0">
                    <span className={`block truncate text-sm font-semibold ${active ? 'text-ink' : 'text-ink-2'}`}>{t.label}</span>
                    <span className="block truncate text-xs text-ink-3">{t.sub}</span>
                  </span>
                  <span aria-hidden className={`absolute inset-x-0 bottom-0 h-0.5 ${active ? t.bar : 'bg-transparent'}`} />
                </button>
              );
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[220px] flex-1">
              <IconSearch size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-3" />
              <input
                ref={searchRef}
                type="search"
                placeholder="Search product, variation or SKU"
                aria-label="Search products"
                className="h-9 w-full rounded-md border border-line bg-surface pl-9 pr-9 text-sm text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-kraft focus:shadow-[0_0_0_1px_var(--kraft)] [&::-webkit-search-cancel-button]:hidden"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') setSearchQuery(''); }}
              />
              {searchQuery ? (
                <button
                  onClick={() => { setSearchQuery(''); searchRef.current?.focus(); }}
                  className="absolute right-1.5 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-ink-3 hover:text-ink"
                  aria-label="Clear search"
                >
                  <IconX size={14} />
                </button>
              ) : (
                <kbd className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border border-line px-1.5 text-[11px] text-ink-3 md:block">/</kbd>
              )}
            </div>

            <div role="group" aria-label="Listed on" className="flex h-9 items-center rounded-md border border-line bg-surface p-0.5">
              {channelTabs.map(tab => (
                <button
                  key={tab.key}
                  aria-pressed={channel === tab.key}
                  onClick={() => setChannel(tab.key)}
                  className={`h-full rounded px-2.5 text-[13px] font-semibold transition-colors ${
                    channel === tab.key ? 'bg-raised text-ink shadow-[inset_0_0_0_1px_var(--line)]' : 'text-ink-2 hover:text-ink'
                  }`}
                >
                  <span className="hidden md:inline">{tab.label}</span>
                  <span className="md:hidden">{tab.short}</span>
                </button>
              ))}
            </div>

            <button
              aria-pressed={hideOut}
              aria-disabled={statusFilter !== 'all' || undefined}
              onClick={() => { if (statusFilter === 'all') setHideOut(h => !h); }}
              title={
                statusFilter !== 'all'
                  ? 'Applies to the All SKUs view'
                  : searching && hideOut
                    ? 'Out-of-stock matches are shown while searching'
                    : hideOut ? 'Show out-of-stock SKUs too' : 'Hide SKUs with no FBA or DEPO stock'
              }
              className={`inline-flex h-9 items-center gap-1.5 rounded-md border px-2.5 text-[13px] font-semibold transition-colors aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${
                hideOut
                  ? 'border-[color-mix(in_oklab,var(--kraft)_55%,var(--line))] bg-raised text-ink'
                  : 'border-line bg-surface text-ink-2 hover:text-ink'
              }`}
            >
              <IconEyeOff size={15} className={hideOut ? 'text-kraft' : ''} />
              Hide out of stock
              <span className="font-medium text-ink-3">{count(stats.out)}</span>
            </button>

            <label className="relative flex h-9 items-center rounded-md border border-line bg-surface pl-2.5 text-[13px] text-ink-2 focus-within:border-kraft focus-within:shadow-[0_0_0_1px_var(--kraft)]">
              <span className="mr-1.5 hidden xl:inline">Sort</span>
              <select
                value={sort}
                onChange={e => chooseSort(e.target.value as SortKey)}
                className="h-full appearance-none bg-transparent pr-7 font-semibold text-ink outline-none"
                aria-label="Sort products"
              >
                {SORTS.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
              <IconSortDesc size={14} className="pointer-events-none absolute right-2 text-ink-3" />
            </label>

            <button
              onClick={() => setExpanded(allExpanded ? new Set() : new Set(families.map(g => g.key)))}
              disabled={filtering || families.length === 0}
              title={filtering ? 'Matching variations are already shown while a search or status filter is on' : undefined}
              className="inline-flex h-9 items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 text-[13px] font-semibold text-ink-2 transition-colors hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
            >
              {allExpanded ? <IconCollapse size={15} /> : <IconExpand size={15} />}
              {allExpanded ? 'Collapse all' : 'Expand all'}
            </button>
          </div>
        </div>

        {channel === 'ebay' && !ebayConnected && !fetching && (
          <ConnectCallout name="eBay" href="/api/ebay/install" text="Authorise eBay to pull listing quantities into the eBay column." />
        )}
        {channel === 'shopify' && !shopifyConnected && !fetching && (
          <ConnectCallout name="Shopify" href="/api/shopify/install" text="Connect your store to sync stock and group variants automatically." />
        )}

        <div className="mb-2 flex items-center justify-between gap-4 text-[13px] text-ink-2">
          <p aria-live="polite">
            {fetching ? 'Loading inventory…' : (
              <>
                Showing {plural(groups.length, 'product')} · {plural(skuCount, 'SKU')}
                {hidingOut && stats.out > 0 && (
                  <>
                    {' · '}{count(stats.out)} out of stock hidden{' '}
                    <button onClick={() => setHideOut(false)} className="font-semibold text-kraft hover:underline">Show</button>
                  </>
                )}
                {outMatches > 0 && <> · includes {count(outMatches)} out of stock</>}
                {filtering && (
                  <button onClick={clearFilters} className="ml-3 font-semibold text-kraft hover:underline">
                    Clear filters
                  </button>
                )}
              </>
            )}
          </p>
          <p className="hidden items-center gap-1.5 text-ink-3 lg:flex">
            <IconPencil size={13} className="text-kraft" />
            DEPO: type <Kbd>120</Kbd>, <Kbd>+50</Kbd> or <Kbd>−12</Kbd> · <Kbd>↑</Kbd><Kbd>↓</Kbd> (Shift ×10) ·
            <Kbd>Enter</Kbd> saves and moves down · <Kbd>⌘Z</Kbd> undoes
          </p>
        </div>

        {/* Desktop table */}
        <div className="hidden overflow-clip rounded-lg border border-line bg-surface md:block">
          <table className="w-full border-separate border-spacing-0">
            <thead>
              <tr className="text-left">
                <th className={`${thBase} pl-4`}>
                  <SortHeader label="Product" caption="Name and SKU" active={sort.startsWith('name')} dir={sort === 'name-desc' ? 'desc' : 'asc'} onClick={() => sortBy('name')} />
                </th>
                <th className={`${thBase} w-[100px] text-right`}><ColHead label="FBA" caption="from Amazon" /></th>
                <th className={`${thBase} depo-band w-[200px] !border-b-2 !border-b-kraft pr-4 text-right`}>
                  <span className="flex items-center justify-end gap-1.5 text-[13px] font-semibold text-kraft">
                    <IconPencil size={13} /> DEPO
                  </span>
                  <span className="block text-[11.5px] text-ink-3">warehouse, editable</span>
                </th>
                {showShopify && <th className={`${thBase} w-[96px] text-right`}><ColHead label="Shopify" caption="from Shopify" /></th>}
                {showEbay && <th className={`${thBase} w-[88px] text-right`}><ColHead label="eBay" caption="from eBay" /></th>}
                <th className={`${thBase} w-[104px] text-right`}>
                  <SortHeader label="Total" caption="FBA + DEPO" align="right" active={sort.startsWith('stock')} dir={sort === 'stock-desc' ? 'desc' : 'asc'} onClick={() => sortBy('stock')} />
                </th>
                <th className={`${thBase} w-[112px] pr-4`}>
                  <SortHeader label="Status" caption="low first" active={sort === 'priority'} dir="asc" onClick={() => chooseSort('priority')} />
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map(group => (
                <GroupRows
                  key={group.key}
                  group={group}
                  fam={family.get(group.key) ?? { size: group.items.length, out: group.outCount, low: group.lowCount }}
                  open={filtering || expanded.has(group.key)}
                  showShopify={showShopify}
                  showEbay={showEbay}
                  onToggle={toggle}
                  onStock={applyStock}
                  onSaved={onDepoSaved}
                  onRenamed={applyGroupName}
                />
              ))}
              {groups.length === 0 && (
                <tr>
                  <td colSpan={colSpan} className="px-4 py-16 text-center">
                    {fetching || !empty ? (
                      <span className="inline-flex items-center gap-2 text-sm text-ink-2"><Spinner /> Loading inventory…</span>
                    ) : (
                      <EmptyState {...empty} />
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/*
          Mobile: stacked cards rather than a horizontally scrollable table.
          Side-scrolling hides FBA/Shopify/eBay behind a swipe most people
          never try, and `overflow-x-auto` also forces overflow-y to `auto`,
          which would make the wrapper a scroll container and break the
          sticky header on the desktop table.
        */}
        <div className="space-y-2.5 md:hidden">
          {groups.map(group => (
            <MobileCard
              key={group.key}
              group={group}
              fam={family.get(group.key) ?? { size: group.items.length, out: group.outCount, low: group.lowCount }}
              open={filtering || expanded.has(group.key)}
              showShopify={showShopify}
              showEbay={showEbay}
              onToggle={toggle}
              onStock={applyStock}
              onSaved={onDepoSaved}
            />
          ))}
          {groups.length === 0 && (
            <div className="py-14 text-center">
              {fetching || !empty
                ? <span className="inline-flex items-center gap-2 text-sm text-ink-2"><Spinner /> Loading inventory…</span>
                : <EmptyState {...empty} />}
            </div>
          )}
        </div>
      </main>

      <Toast
        slots={[
          { key: 'sync', notice, onDismiss: () => setNotice(null) },
          { key: 'edit', notice: editNotice, onDismiss: dismissEdit },
        ]}
      />

      <SettingsDialog
        open={showSettings}
        onClose={() => setShowSettings(false)}
        deductAmazon={deductAmazon}
        onDeductAmazon={saveDeduction}
        connections={[
          { key: 'amazon', name: 'Amazon', connected: true, lastSync: lastSync.amazon },
          { key: 'shopify', name: 'Shopify', connected: shopifyConnected, lastSync: lastSync.shopify, installHref: '/api/shopify/install', onDisconnect: disconnectShopify },
          { key: 'ebay', name: 'eBay', connected: ebayConnected, lastSync: lastSync.ebay, installHref: '/api/ebay/install', onDisconnect: disconnectEbay },
        ]}
      />

      {showReceive && (
        <BulkReceiveModal
          inventory={inventory}
          onClose={() => setShowReceive(false)}
          onSaved={async ({ linesApplied, totalUnits }) => {
            setShowReceive(false);
            await fetchInventory();
            refreshSheetStatusSoon();
            flash(`Delivery recorded — ${totalUnits} units across ${linesApplied} product${linesApplied === 1 ? '' : 's'}`, 6000);
          }}
        />
      )}
    </div>
    </DataVersion.Provider>
  );
}

function ColHead({ label, caption }: { label: string; caption: string }) {
  return (
    <>
      <span className="block text-[13px] font-semibold text-ink">{label}</span>
      <span className="block whitespace-nowrap text-[11.5px] text-ink-3">{caption}</span>
    </>
  );
}

function SortHeader({ label, caption, active, dir, onClick, align = 'left' }: {
  label: string; caption: string; active: boolean; dir: 'asc' | 'desc';
  onClick: () => void; align?: 'left' | 'right';
}) {
  const Arrow = dir === 'asc' ? IconSortAsc : IconSortDesc;
  return (
    <button
      onClick={onClick}
      aria-label={`Sort by ${label.toLowerCase()}`}
      className={`group/sort -my-1 inline-block rounded px-1 py-1 ${align === 'right' ? '-mr-1 text-right' : '-ml-1 text-left'}`}
    >
      <span className={`flex items-center gap-1 text-[13px] font-semibold ${align === 'right' ? 'justify-end' : ''} ${active ? 'text-kraft' : 'text-ink group-hover/sort:text-kraft'}`}>
        {label}
        <Arrow size={13} className={active ? '' : 'opacity-0 group-hover/sort:opacity-60'} />
      </span>
      <span className="block whitespace-nowrap text-[11.5px] font-normal text-ink-3">{caption}</span>
    </button>
  );
}

function EmptyState({ message, actions }: { message: string; actions: Array<{ label: string; onClick: () => void }> }) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-2">{message}</p>
      {actions.map(a => (
        <button
          key={a.label}
          onClick={a.onClick}
          className="rounded-md border border-line bg-raised px-3 py-1.5 text-sm font-semibold text-ink hover:border-kraft"
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="rounded border border-line px-1 font-sans text-[11px] text-ink-2">{children}</kbd>;
}

function ConnectCallout({ name, href, text }: { name: string; href: string; text: string }) {
  return (
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-line bg-surface px-4 py-3">
      <div>
        <p className="text-sm font-semibold text-ink">{name} is not connected</p>
        <p className="mt-0.5 text-sm text-ink-2">{text}</p>
      </div>
      <a href={href} className="rounded-md bg-kraft px-3.5 py-2 text-sm font-semibold text-kraft-ink hover:bg-kraft-strong">
        Connect {name}
      </a>
    </div>
  );
}

/**
 * An eBay quantity, marked when it is a sum across more than one listing.
 *
 * eBay treats each listing as an independent stock pool and will sell from
 * all of them, so two listings of 40 mean it is prepared to ship 80 of stock
 * that may only exist once. The number stays truthful about that exposure;
 * the marker stops it reading as a single healthy figure.
 */
function EbayQty({ value, listings }: { value: number; listings: number }) {
  if (listings <= 1) return <Num value={value} />;
  return (
    <span
      className="inline-flex items-center gap-1 rounded bg-[color-mix(in_oklab,var(--low)_14%,transparent)] px-1.5"
      title={`Across ${listings} separate eBay listings. eBay can sell from each independently, so it may oversell.`}
    >
      <span className="text-sm font-semibold text-low">{count(value)}</span>
      <span aria-hidden className="text-[11px] text-low">⚠</span>
      <span className="sr-only">on {listings} eBay listings</span>
    </span>
  );
}

/** Group-level DEPO sum, laid out to line up with the editable cells below it. */
function DepoSum({ value }: { value: number }) {
  return (
    <span className="inline-flex items-center justify-end gap-1.5" title="Sum of the variations’ DEPO stock — edit each variation">
      <span className={`w-[106px] text-center text-sm font-semibold ${value === 0 ? ZERO : 'text-ink'}`}>
        <Flash value={value} />
      </span>
      <span className="w-[64px]" />
    </span>
  );
}

function TotalCell({ total, strong }: { total: number; strong?: boolean }) {
  // Zero is muted rather than red: the row's Out pill already says it.
  const s = statusOf(total);
  const color = s === 'out' ? ZERO : s === 'low' ? 'text-low' : 'text-ink';
  return (
    <span className={`text-sm ${strong ? 'font-bold' : 'font-semibold'} ${color}`}>
      <Flash value={total} />
    </span>
  );
}

/** A product family as a whole, before filters: size and how many SKUs are out or low. */
type FamilyStats = { size: number; out: number; low: number };

function GroupRows({ group, fam, open, showShopify, showEbay, onToggle, onStock, onSaved, onRenamed }: {
  group: ProductGroup;
  fam: FamilyStats;
  open: boolean;
  showShopify: boolean;
  showEbay: boolean;
  onToggle: (key: string) => void;
  onStock: (sku: string, next: number) => void;
  onSaved: (save: DepoSave) => void;
  onRenamed: (key: string, name: string, isOverride: boolean) => void;
}) {
  const only = group.items[0];
  const td = 'border-b border-line-soft px-3';
  // More than one variation exists, even if a filter currently shows fewer.
  const family = fam.size > 1;
  const partial = group.items.length < fam.size;

  return (
    <>
      <tr className={`transition-colors hover:bg-raised/50 ${open && family ? 'bg-raised/40' : ''}`}>
        <td className={`${td} py-2.5 pl-4`}>
          <div className="flex items-center gap-2">
            {family ? (
              <button
                onClick={() => onToggle(group.key)}
                className="-ml-1 grid h-7 w-7 shrink-0 place-items-center rounded text-ink-2 transition-colors hover:bg-raised hover:text-ink"
                aria-expanded={open}
                aria-label={`${open ? 'Collapse' : 'Expand'} ${group.name}`}
              >
                <IconChevron size={15} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
              </button>
            ) : (
              <span className="w-6 shrink-0" />
            )}

            <div className="min-w-0">
              <GroupNameEditor
                groupKey={group.key}
                name={group.name}
                display={displayName(group.name)}
                isOverride={group.nameIsOverride}
                onSaved={onRenamed}
              />
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2">
                {family ? (
                  <>
                    <span>{partial ? `${group.items.length} of ${fam.size} variations` : `${fam.size} variations`}</span>
                    {fam.out > 0 && <Chip tone="out">{fam.out} out</Chip>}
                    {fam.low > 0 && <Chip tone="low">{fam.low} low</Chip>}
                  </>
                ) : (
                  <>
                    <span className="code">{only.sku}</span>
                    {only.fba_inbound > 0 && <InTransit units={only.fba_inbound} />}
                  </>
                )}
              </p>
            </div>
          </div>
        </td>

        <td className={`${td} text-right`}><Num value={group.fba} /></td>
        <td className={`${td} depo-band pr-4 text-right`}>
          {family
            ? <DepoSum value={group.shop} />
            : <StockAdjuster sku={only.sku} label={displayName(group.name)} value={only.shop_stock || 0} onChange={onStock} onSaved={onSaved} />}
        </td>
        {showShopify && <td className={`${td} text-right`}><Num value={group.shopify} /></td>}
        {showEbay && (
          <td className={`${td} text-right`}>
            <EbayQty value={group.ebay} listings={group.ebayDuplicates > 0 ? 2 : 1} />
          </td>
        )}
        <td className={`${td} text-right`}><TotalCell total={group.total} strong /></td>
        <td className={`${td} pr-4`}><StatusPill status={group.status} /></td>
      </tr>

      {family && open && group.items.map((item, idx) => {
        const total = totalStock(item);
        const last = idx === group.items.length - 1;
        return (
          <tr key={item.sku} className="bg-sunken/50 transition-colors hover:bg-raised/40">
            <td className={`${td} relative py-2 pl-[52px]`}>
              {/* Tree rule tying each variation to its product row. */}
              <span aria-hidden className={`absolute left-[29px] top-0 w-px bg-line ${last ? 'h-1/2' : 'h-full'}`} />
              <span aria-hidden className="absolute left-[29px] top-1/2 h-px w-3 bg-line" />
              <p className="truncate text-sm font-medium text-ink">
                {item.variant_label || <span className="italic text-ink-3">Unlabelled</span>}
              </p>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-ink-2">
                <span className="code">{item.sku}</span>
                {item.fba_inbound > 0 && <InTransit units={item.fba_inbound} />}
              </p>
            </td>
            <td className={`${td} text-right`}><Num value={item.fba_quantity || 0} /></td>
            <td className={`${td} depo-band pr-4 text-right`}>
              <StockAdjuster
                sku={item.sku}
                label={`${displayName(group.name)} ${item.variant_label || ''}`.trim()}
                value={item.shop_stock || 0}
                onChange={onStock}
                onSaved={onSaved}
              />
            </td>
            {showShopify && <td className={`${td} text-right`}><Num value={item.shopify_quantity || 0} /></td>}
            {showEbay && (
              <td className={`${td} text-right`}>
                <EbayQty value={item.ebay_quantity || 0} listings={item.ebay_listing_count || 0} />
              </td>
            )}
            <td className={`${td} text-right`}><TotalCell total={total} /></td>
            <td className={`${td} pr-4`}><StatusPill status={statusOf(total)} /></td>
          </tr>
        );
      })}
    </>
  );
}

function Chip({ tone, children }: { tone: 'out' | 'low'; children: React.ReactNode }) {
  return (
    <span className={`rounded px-1.5 py-px text-[11px] font-semibold ${STATUS_STYLES[tone].text} ${STATUS_STYLES[tone].tint}`}>
      {children}
    </span>
  );
}

function InTransit({ units }: { units: number }) {
  return (
    <span className="font-semibold text-transfer" title="Units in transit to an Amazon fulfilment centre">
      ↗ {count(units)} in transit to FBA
    </span>
  );
}

/**
 * The per-channel stock figures, laid out for a narrow screen.
 *
 * On mobile these numbers previously had nowhere to live — the desktop table
 * is hidden below `md`, so FBA, Shopify and eBay were only reachable by
 * rotating the phone. Each figure gets its own labelled cell here, sized to
 * stay on one line in iPhone portrait even with four channels shown.
 */
function MetricStrip({ fba, shop, shopify, ebay, showShopify, showEbay }: {
  fba: number;
  shop: number;
  shopify: number;
  ebay: number;
  showShopify: boolean;
  showEbay: boolean;
}) {
  const cells: Array<{ label: string; value: number; depo?: boolean }> = [
    { label: 'FBA', value: fba },
    { label: 'DEPO', value: shop, depo: true },
  ];
  if (showShopify) cells.push({ label: 'Shopify', value: shopify });
  if (showEbay) cells.push({ label: 'eBay', value: ebay });

  return (
    <div
      className="grid divide-x divide-line-soft border-t border-line-soft"
      style={{ gridTemplateColumns: `repeat(${cells.length}, minmax(0, 1fr))` }}
    >
      {cells.map(cell => (
        <div key={cell.label} className={`min-w-0 px-1 py-2 text-center ${cell.depo ? 'depo-band' : ''}`}>
          <p className={`truncate text-[11px] font-semibold ${cell.depo ? 'text-kraft' : 'text-ink-3'}`}>{cell.label}</p>
          <p className={`truncate text-sm font-semibold ${cell.value === 0 ? ZERO : 'text-ink'}`}>
            {count(cell.value)}
          </p>
        </div>
      ))}
    </div>
  );
}

function MobileCard({ group, fam, open, showShopify, showEbay, onToggle, onStock, onSaved }: {
  group: ProductGroup;
  fam: FamilyStats;
  open: boolean;
  showShopify: boolean;
  showEbay: boolean;
  onToggle: (key: string) => void;
  onStock: (sku: string, next: number) => void;
  onSaved: (save: DepoSave) => void;
}) {
  const only = group.items[0];
  const family = fam.size > 1;
  const name = displayName(group.name);
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface">
      <button
        onClick={() => family && onToggle(group.key)}
        aria-expanded={family ? open : undefined}
        className="flex w-full items-start justify-between gap-3 p-3.5 text-left"
      >
        <div className="flex min-w-0 flex-1 gap-2">
          {family && <IconChevron size={15} className={`mt-0.5 shrink-0 text-ink-2 transition-transform ${open ? 'rotate-90' : ''}`} />}
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-ink" title={name !== group.name ? group.name : undefined}>{name}</p>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2">
              {family
                ? <span>{group.items.length < fam.size ? `${group.items.length} of ${fam.size}` : fam.size} variations</span>
                : <span className="code">{only.sku}</span>}
              {fam.out > 0 && family && <Chip tone="out">{fam.out} out</Chip>}
              {fam.low > 0 && family && <Chip tone="low">{fam.low} low</Chip>}
            </p>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="type-wide text-xl font-semibold leading-none"><TotalCell total={group.total} strong /></p>
          <div className="mt-1.5"><StatusPill status={group.status} /></div>
        </div>
      </button>

      <MetricStrip
        fba={group.fba}
        shop={group.shop}
        shopify={group.shopify}
        ebay={group.ebay}
        showShopify={showShopify}
        showEbay={showEbay}
      />

      {!family ? (
        <div className="depo-band border-t border-line-soft px-3.5 py-3">
          <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-kraft"><IconPencil size={12} /> DEPO stock</p>
          <StockAdjuster block sku={only.sku} label={name} value={only.shop_stock || 0} onChange={onStock} onSaved={onSaved} />
        </div>
      ) : open && (
        <div className="divide-y divide-line-soft border-t border-line-soft bg-sunken/50">
          {group.items.map(item => {
            const total = totalStock(item);
            return (
              <div key={item.sku} className="px-3.5 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-ink">{item.variant_label || item.sku}</p>
                    <p className="code truncate text-xs text-ink-2">{item.sku}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-sm"><TotalCell total={total} strong /></p>
                    <StatusPill status={statusOf(total)} />
                  </div>
                </div>
                <p className="mt-2 flex gap-3 text-xs text-ink-2">
                  <span>FBA <MobileFig value={item.fba_quantity || 0} /></span>
                  {showShopify && <span>Shopify <MobileFig value={item.shopify_quantity || 0} /></span>}
                  {showEbay && <span>eBay <MobileFig value={item.ebay_quantity || 0} /></span>}
                </p>
                <div className="mt-2.5">
                  <StockAdjuster
                    block
                    sku={item.sku}
                    label={`${name} ${item.variant_label || ''}`.trim()}
                    value={item.shop_stock || 0}
                    onChange={onStock}
                    onSaved={onSaved}
                  />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function MobileFig({ value }: { value: number }) {
  return <span className={`font-semibold ${value === 0 ? ZERO : 'text-ink'}`}>{count(value)}</span>;
}
