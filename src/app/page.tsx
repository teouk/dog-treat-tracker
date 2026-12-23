'use client';
import { createContext, useContext, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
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
  IconRefresh, IconSearch, IconSettings, IconSortAsc, IconSortDesc, IconX, IconCopy, IconCheck, IconClipboardCheck, Spinner,
} from '@/components/Icons';
import Dialog from '@/components/Dialog';
import SkuDrawer from '@/components/SkuDrawer';
import UnpricedDialog from '@/components/UnpricedDialog';
import type { SkuMeta } from '@/lib/sku-meta';
import {
  type InventoryItem, type Channel, type StatusFilter, type Status, type ProductGroup,
  statusOf, itemStatus, thresholdOf, totalStock, buildGroups, compareBox, stockValue,
} from '@/lib/inventory-view';
import { count, formatWhen, gbp, plural } from '@/lib/format';
import { restockText } from '@/lib/restock';
import FbaFigure, { sumBreakdown } from '@/components/FbaFigure';
import BoxBadge, { boxesOf } from '@/components/BoxBadge';
import { displayName } from '@/lib/product-name';
import { useNow } from '@/lib/use-now';
import { useWide } from '@/lib/use-wide';

type SortKey = 'priority' | 'box' | 'name-asc' | 'name-desc' | 'stock-asc' | 'stock-desc';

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
  { key: 'box', label: 'Box No' },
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
 * Count mode survives a reload within the tab (a count is interrupted by
 * phone calls and deliveries), but not into tomorrow's session.
 */
const COUNT_STORAGE_KEY = 'inv.count';
type CountState = { on: boolean; verified: string[] };

function storedCount(): CountState {
  try {
    const v = JSON.parse(window.sessionStorage.getItem(COUNT_STORAGE_KEY) || 'null');
    if (v && typeof v.on === 'boolean' && Array.isArray(v.verified)) {
      return { on: v.on, verified: v.verified.filter((x: unknown): x is string => typeof x === 'string') };
    }
  } catch {
    // No storage, or something unreadable in it: start a fresh count.
  }
  return { on: false, verified: [] };
}

function saveCount(on: boolean, verified: Set<string>) {
  try {
    window.sessionStorage.setItem(COUNT_STORAGE_KEY, JSON.stringify({ on, verified: [...verified] }));
  } catch {
    // Progress is not kept across a reload on this device; the count goes on.
  }
}

/**
 * Priority order: what needs action first. Low stock is the reorder list, so
 * it leads (lowest first); healthy stock follows; out of stock goes last —
 * by default it is hidden altogether.
 */
const RANK: Record<Status, number> = { low: 0, in: 1, out: 2 };
const rankOf = (i: InventoryItem) => RANK[itemStatus(i)];

/** Shelf order: box by box (13, 16, 161, Y16), SKUs without a box last. */
const byBox = (a: InventoryItem, b: InventoryItem) => compareBox(a.box_no, b.box_no) || a.sku.localeCompare(b.sku);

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
  const wide = useWide();
  const [inventory, setInventory] = useState<InventoryItem[]>([]);
  const [fetching, setFetching] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [amazonLoading, setAmazonLoading] = useState(false);
  const [fullSyncLoading, setFullSyncLoading] = useState(false);
  const [shopifyLoading, setShopifyLoading] = useState(false);
  const [ebayLoading, setEbayLoading] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [channel, setChannel] = useState<Channel>('all');
  // Count mode walks the shelves, so it starts in box order.
  const [sort, setSort] = useState<SortKey>(() => (storedCount().on ? 'box' : storedSort()));
  const [countMode, setCountMode] = useState(() => storedCount().on);
  /** SKUs whose DEPO figure has been checked against the shelf in this count. */
  const [verified, setVerified] = useState<Set<string>>(() => new Set(storedCount().verified));
  // On by default every visit: the page opens on stock that needs action.
  const [hideOut, setHideOut] = useState(true);
  // Taken as connected until the server says otherwise, so "Connect" never
  // flashes up on a store that already is.
  const [shopifyConnected, setShopifyConnected] = useState(true);
  const [ebayConnected, setEbayConnected] = useState(true);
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
  /** The restock list, when the clipboard was not available to take it. */
  const [restockFallback, setRestockFallback] = useState<string | null>(null);
  /** The SKU whose details drawer is open. */
  const [drawerSku, setDrawerSku] = useState<string | null>(null);
  const [showUnpriced, setShowUnpriced] = useState(false);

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

  // Starts while the session is still being checked rather than after it. A
  // signed-out visitor's requests are refused and ignored; signing in flips
  // this back and loads everything then.
  const signedOut = authStatus === 'unauthenticated';
  useEffect(() => {
    if (signedOut) return;
    let cancelled = false;

    // Each on its own: the table shows as soon as the inventory is here, and
    // no other answer can hold it up or break it.
    async function load(url: string, apply: (body: unknown) => void) {
      const res = await fetch(url).catch(() => null);
      if (res?.status === 401) return;
      const body = res?.ok ? await res.json().catch(() => null) : null;
      if (!cancelled) apply(body);
    }

    void load('/api/inventory', body => {
      if (Array.isArray(body)) setInventory(body);
      setLoadFailed(!Array.isArray(body));
      setFetching(false);
    });
    void load('/api/shopify/status', body => {
      if (body) setShopifyConnected(!!(body as { connected?: boolean }).connected);
    });
    void load('/api/ebay/status', body => {
      if (body) setEbayConnected(!!(body as { connected?: boolean }).connected);
    });
    void load('/api/settings', body => {
      const deduct = (body as { deductOutboundAmazon?: unknown } | null)?.deductOutboundAmazon;
      if (typeof deduct === 'boolean') setDeductAmazon(deduct);
    });
    void load('/api/sheets/status', body => {
      if (body) setSheetStatus(body as SheetStatus);
    });

    return () => { cancelled = true; };
  }, [signedOut]);

  /** "Try again" after the inventory did not load. */
  async function retryLoad() {
    setFetching(true);
    try {
      await fetchInventory();
    } catch {
      // Still unreachable; the message stays.
    } finally {
      setFetching(false);
    }
  }

  async function fetchInventory() {
    const res = await fetch('/api/inventory');
    const data = await res.json();
    if (!Array.isArray(data)) return;
    setInventory(data);
    setLoadFailed(false);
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
    // A sort picked mid-count is for this count only.
    if (countMode) return;
    try {
      window.localStorage.setItem(SORT_STORAGE_KEY, next);
    } catch {
      // Not remembered on this device; the choice still applies now.
    }
  }

  /** Box No, unit cost or alert saved in the drawer: no refetch, nothing else moved. */
  function applyMeta(sku: string, meta: SkuMeta) {
    setInventory(prev => prev.map(i => (i.sku === sku ? { ...i, ...meta } : i)));
  }

  function applyGroupName(groupKey: string, name: string, isOverride: boolean) {
    setInventory(prev => prev.map(i =>
      i.group_key === groupKey
        ? { ...i, group_name: name || i.group_name, group_name_is_override: isOverride }
        : i
    ));
    if (!isOverride) fetchInventory();
  }

  function toggleCountMode() {
    const on = !countMode;
    setCountMode(on);
    setSort(on ? 'box' : storedSort());
    saveCount(on, verified);
  }

  /** Enter on a DEPO figure, or a save, in Count mode. */
  function markVerified(sku: string) {
    setVerified(prev => {
      if (prev.has(sku)) return prev;
      const next = new Set(prev).add(sku);
      saveCount(true, next);
      return next;
    });
  }

  function toggleVerified(sku: string) {
    setVerified(prev => {
      const next = new Set(prev);
      if (!next.delete(sku)) next.add(sku);
      saveCount(true, next);
      return next;
    });
  }

  function restartCount() {
    const none = new Set<string>();
    setVerified(none);
    saveCount(countMode, none);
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
      const s = itemStatus(item);
      if (s === 'out') out++;
      else if (s === 'low') low++;
      else inStock++;
    }
    return { products: allGroups.length, skus: channelItems.length, inStock, low, out };
  }, [allGroups, channelItems]);

  /**
   * What the stock is worth at cost, across the whole catalogue whatever the
   * tab or filter: (DEPO + FBA) × unit cost, as GLORIOUS!J113 adds it up.
   * SKUs with stock but no cost count as nothing and are named as unpriced.
   */
  const valuation = useMemo(() => {
    let depo = 0, fba = 0, priced = 0;
    const unpriced: InventoryItem[] = [];
    for (const item of inventory) {
      if (item.unit_cost === null || item.unit_cost === undefined) {
        if (totalStock(item) > 0) unpriced.push(item);
        continue;
      }
      priced++;
      const v = stockValue(item);
      depo += v.depo;
      fba += v.fba;
    }
    // Most stock first: that is where a missing cost hides the most value.
    unpriced.sort((a, b) => totalStock(b) - totalStock(a) || a.sku.localeCompare(b.sku));
    return { depo, fba, total: depo + fba, priced, unpriced };
  }, [inventory]);

  // Deferred, so each keystroke appears at once and the list catches up.
  const query = useDeferredValue(searchQuery).trim().toLowerCase();
  const searching = query !== '';
  /** A search or a status tile: matching variations are shown, so families open. */
  const filtering = searching || statusFilter !== 'all';
  /**
   * Out-of-stock SKUs are left out of the All view by default. A search always
   * looks through them — someone looking up a SKU to restock must never be told
   * it does not exist — and the Out of stock tile shows nothing else.
   */
  const hidingOut = hideOut && statusFilter === 'all' && !searching && !countMode;

  const { groups, skuCount, outMatches, otherStatusMatches, shownItems } = useMemo(() => {
    // "#Y33" and "y33" both find box Y33.
    const boxQuery = query.replace(/^#\s*/, '');
    const matches = (i: InventoryItem) =>
      !query ||
      i.group_name.toLowerCase().includes(query) ||
      i.sku.toLowerCase().includes(query) ||
      (i.variant_label || '').toLowerCase().includes(query) ||
      (i.product_name || '').toLowerCase().includes(query) ||
      (!!boxQuery && !!i.box_no && i.box_no.toLowerCase().includes(boxQuery));

    // Filter SKUs first, then group what is left: a search for "15cm" or the
    // Out of stock filter shows just the matching variations of each family.
    const visible = channelItems.filter(i => {
      const s = itemStatus(i);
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
      case 'box': {
        for (const g of list) g.items.sort(byBox);
        list.sort((a, b) => compareBox(a.items[0].box_no, b.items[0].box_no) || byName(a, b));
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
      outMatches: searching ? visible.filter(i => itemStatus(i) === 'out').length : 0,
      // A tile can hide what a search is looking for; say so in the empty state.
      otherStatusMatches: searching && statusFilter !== 'all' && visible.length === 0
        ? channelItems.filter(matches).length
        : 0,
      shownItems: list.flatMap(g => g.items),
    };
  }, [channelItems, statusFilter, hidingOut, query, searching, sort]);

  /**
   * Count mode lists SKUs, not families: a family's variations can sit in
   * different boxes, and the walk goes box by box.
   */
  const countItems = useMemo(
    () => (!countMode ? [] : sort === 'box' ? [...shownItems].sort(byBox) : shownItems),
    [countMode, shownItems, sort],
  );
  const countDone = countItems.filter(i => verified.has(i.sku)).length;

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

  const drawerItem = drawerSku ? inventory.find(i => i.sku === drawerSku) ?? null : null;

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
      loading: fetching,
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
      loading: fetching,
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
      loading: fetching,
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
      sub: plural(stats.products, 'product'),
      text: 'text-ink', bar: 'bg-kraft',
    },
    { key: 'in', value: stats.inStock, label: 'In stock', sub: 'Above alert', text: 'text-ok', bar: 'bg-ok' },
    { key: 'low', value: stats.low, label: 'Low stock', sub: 'At or below alert', text: 'text-low', bar: 'bg-low' },
    { key: 'out', value: stats.out, label: 'Out of stock', sub: 'No units left', text: 'text-out', bar: 'bg-out' },
  ];

  function clearFilters() {
    setSearchQuery('');
    setStatusFilter('all');
  }

  /**
   * The SKUs on screen as a plain list in shelf order, for a restock run or a
   * message to the supplier. If the browser refuses the clipboard, the list
   * opens in a dialog to copy by hand.
   */
  async function copyRestockList() {
    const label = statusFilter === 'out' ? 'Out of stock' : 'Low stock';
    const date = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
    const text = restockText(shownItems, `Restock list · ${label} · ${date}`);
    try {
      await navigator.clipboard.writeText(text);
      flash(`Copied ${plural(shownItems.length, 'SKU')} to the clipboard, in box order`, 4000);
    } catch {
      setRestockFallback(text);
    }
  }

  function sortBy(column: 'name' | 'stock') {
    if (column === 'name') chooseSort(sort === 'name-asc' ? 'name-desc' : 'name-asc');
    else chooseSort(sort === 'stock-asc' ? 'stock-desc' : 'stock-asc');
  }

  const statusLabel = tiles.find(t => t.key === statusFilter)?.label.toLowerCase();
  const empty: { message: string; actions: Array<{ label: string; onClick: () => void }> } | null = fetching
    ? null
    : loadFailed && inventory.length === 0
      ? { message: 'The inventory did not load. Check the connection and try again.', actions: [{ label: 'Try again', onClick: () => void retryLoad() }] }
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
          countMode={{ on: countMode, onToggle: toggleCountMode }}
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

        {countMode && (
          <CountBanner
            done={countDone}
            total={countItems.length}
            onRestart={restartCount}
            onExit={toggleCountMode}
            className="sticky top-0 z-30 -mx-4 mt-3 flex rounded-none border-x-0 md:hidden"
          />
        )}

        {/* Sticky on wider screens: overview, filters and sort stay in reach down a long list. */}
        <div ref={filtersRef} className="z-20 bg-canvas pb-3 pt-4 md:sticky md:top-0">
          {countMode && (
            <CountBanner
              done={countDone}
              total={countItems.length}
              onRestart={restartCount}
              onExit={toggleCountMode}
              className="mb-3 hidden md:flex"
            />
          )}
          <div className="overflow-hidden rounded-lg border border-line bg-surface xl:flex">
          <div
            role="group"
            aria-label="Filter by stock status"
            className="grid grid-cols-2 divide-line-soft max-sm:[&>*:nth-child(-n+2)]:border-b max-sm:[&>*:nth-child(-n+2)]:border-line-soft max-sm:[&>*:nth-child(odd)]:border-r max-sm:[&>*:nth-child(odd)]:border-line-soft sm:grid-cols-4 sm:divide-x xl:min-w-0 xl:flex-[4]"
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
                    {/* Wraps rather than truncates in the narrow phone tiles. */}
                    <span className="block text-xs leading-snug text-ink-3 sm:truncate">{t.sub}</span>
                  </span>
                  <span aria-hidden className={`absolute inset-x-0 bottom-0 h-0.5 ${active ? t.bar : 'bg-transparent'}`} />
                </button>
              );
            })}
          </div>
          <StockValueTile value={valuation} loading={fetching} onShowUnpriced={() => setShowUnpriced(true)} />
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
              aria-pressed={hideOut && !countMode}
              aria-disabled={statusFilter !== 'all' || countMode || undefined}
              onClick={() => { if (statusFilter === 'all' && !countMode) setHideOut(h => !h); }}
              title={
                countMode
                  ? 'Count mode lists every SKU, out of stock included'
                  : statusFilter !== 'all'
                  ? 'Applies to the All SKUs view'
                  : searching && hideOut
                    ? 'Out-of-stock matches are shown while searching'
                    : hideOut ? 'Show out-of-stock SKUs too' : 'Hide SKUs with no FBA or DEPO stock'
              }
              className={`inline-flex h-9 items-center gap-1.5 rounded-md border px-2.5 text-[13px] font-semibold transition-colors aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${
                hideOut && !countMode
                  ? 'border-[color-mix(in_oklab,var(--kraft)_55%,var(--line))] bg-raised text-ink'
                  : 'border-line bg-surface text-ink-2 hover:text-ink'
              }`}
            >
              <IconEyeOff size={15} className={hideOut && !countMode ? 'text-kraft' : ''} />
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
              disabled={countMode || filtering || families.length === 0}
              title={
                countMode
                  ? 'Count mode lists every variation'
                  : filtering ? 'Matching variations are already shown while a search or status filter is on' : undefined
              }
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
                {/* How many are hidden is shown once, on the Hide out of stock pill. */}
                Showing {plural(groups.length, 'product')} · {plural(skuCount, 'SKU')}
                {outMatches > 0 && <> · includes {count(outMatches)} out of stock</>}
                {filtering && (
                  <button onClick={clearFilters} className="ml-3 font-semibold text-kraft hover:underline">
                    Clear filters
                  </button>
                )}
                {(statusFilter === 'low' || statusFilter === 'out') && skuCount > 0 && (
                  <button
                    onClick={() => void copyRestockList()}
                    title="Box No · SKU · Product · DEPO / FBA · Alert, in box order"
                    className="ml-3 inline-flex items-center gap-1 align-middle font-semibold text-kraft hover:underline"
                  >
                    <IconCopy size={14} /> Copy restock list
                  </button>
                )}
              </>
            )}
          </p>
          <p className={`hidden items-center gap-1.5 text-ink-3 ${countMode ? '' : 'lg:flex'}`}>
            <IconPencil size={13} className="text-kraft" />
            DEPO: type <Kbd>120</Kbd>, <Kbd>+50</Kbd> or <Kbd>−12</Kbd> · <Kbd>↑</Kbd><Kbd>↓</Kbd> (Shift ×10) ·
            <Kbd>Enter</Kbd> saves and moves down · <Kbd>⌘Z</Kbd> undoes
          </p>
        </div>

        {countMode && (
          <CountTable
            wide={wide}
            items={countItems}
            byBox={sort === 'box'}
            verified={verified}
            thBase={thBase}
            empty={groups.length === 0 ? (fetching || !empty ? null : empty) : null}
            onStock={applyStock}
            onSaved={onDepoSaved}
            onConfirm={markVerified}
            onToggleVerified={toggleVerified}
            onOpen={setDrawerSku}
          />
        )}

        {/* Desktop table */}
        {wide && !countMode && (
          <div className="overflow-clip rounded-lg border border-line bg-surface">
            <table className="w-full border-separate border-spacing-0">
              <thead>
                <tr className="text-left">
                  <th className={`${thBase} pl-4`}>
                    <SortHeader label="Product" caption="Name, SKU and box" active={sort.startsWith('name')} dir={sort === 'name-desc' ? 'desc' : 'asc'} onClick={() => sortBy('name')} />
                  </th>
                  <th className={`${thBase} w-[124px] text-right`}><ColHead label="FBA" caption="from Amazon" /></th>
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
                    onOpen={setDrawerSku}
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
        )}

        {/*
          Mobile: stacked cards rather than a horizontally scrollable table.
          Side-scrolling hides FBA/Shopify/eBay behind a swipe most people
          never try, and `overflow-x-auto` also forces overflow-y to `auto`,
          which would make the wrapper a scroll container and break the
          sticky header on the desktop table.
        */}
        {!wide && !countMode && (
          <div className="space-y-2.5">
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
                onOpen={setDrawerSku}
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
        )}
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

      <UnpricedDialog
        open={showUnpriced}
        items={valuation.unpriced}
        onClose={() => setShowUnpriced(false)}
        onOpenSku={setDrawerSku}
      />

      {drawerItem && (
        <SkuDrawer
          key={drawerItem.sku}
          item={drawerItem}
          status={<StatusPill status={itemStatus(drawerItem)} />}
          onClose={() => setDrawerSku(null)}
          onMetaSaved={applyMeta}
        />
      )}

      <Dialog
        open={restockFallback !== null}
        onClose={() => setRestockFallback(null)}
        title="Restock list"
        description="This browser did not allow copying. Select the list and copy it from here."
        width="lg"
      >
        <div className="p-5">
          <textarea
            readOnly
            autoFocus
            value={restockFallback ?? ''}
            onFocus={e => e.currentTarget.select()}
            rows={14}
            aria-label="Restock list"
            className="w-full resize-y rounded-md border border-line bg-sunken p-3 font-mono text-xs leading-relaxed text-ink outline-none focus:border-kraft"
          />
        </div>
      </Dialog>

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

/** Where a count stands, with the way out. Sticky, so it stays in view down the list. */
function CountBanner({ done, total, onRestart, onExit, className }: {
  done: number;
  total: number;
  onRestart: () => void;
  onExit: () => void;
  className: string;
}) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div
      className={`items-center gap-3 border border-[color-mix(in_oklab,var(--kraft)_50%,var(--line))] bg-[color-mix(in_oklab,var(--kraft)_10%,var(--surface))] px-4 py-2 sm:rounded-lg ${className}`}
    >
      <IconClipboardCheck size={18} className="shrink-0 text-kraft" />
      <p role="status" className="min-w-0 text-sm text-ink">
        <span className="font-semibold">Count mode</span>
        <span className="text-ink-2"> · {count(done)} of {plural(total, 'SKU')} verified</span>
      </p>
      <span aria-hidden className="hidden h-1.5 w-28 shrink-0 overflow-hidden rounded-full bg-sunken sm:block">
        <span className="block h-full rounded-full bg-ok transition-[width] duration-300" style={{ width: `${pct}%` }} />
      </span>
      <span className="flex-1" />
      <p className="hidden items-center gap-1.5 text-xs text-ink-3 xl:flex">
        <Kbd>Enter</Kbd> confirms the shelf matches and moves down · type the count to correct it
      </p>
      {done > 0 && (
        <button onClick={onRestart} className="hidden whitespace-nowrap text-xs font-semibold text-ink-2 hover:text-ink sm:block">
          Start over
        </button>
      )}
      <button
        onClick={onExit}
        className="inline-flex h-8 shrink-0 items-center rounded-md border border-line bg-surface px-3 text-[13px] font-semibold text-ink transition-colors hover:border-kraft"
      >
        Exit
      </button>
    </div>
  );
}

/** Ticked once a SKU's DEPO figure has been checked against the shelf. */
function VerifyToggle({ sku, on, onToggle }: { sku: string; on: boolean; onToggle: (sku: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onToggle(sku)}
      aria-pressed={on}
      aria-label={`${sku} verified`}
      title={on ? 'Verified. Click to count it again' : 'Mark as verified without changing the figure'}
      className={`inline-flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-md border px-3 text-sm font-semibold transition-colors ${
        on
          ? 'border-[color-mix(in_oklab,var(--ok)_55%,var(--line))] bg-[color-mix(in_oklab,var(--ok)_14%,transparent)] text-ok'
          : 'border-line text-ink-3 hover:border-ok hover:text-ok'
      }`}
    >
      <IconCheck size={18} />
      <span className="max-sm:sr-only">{on ? 'Verified' : 'Verify'}</span>
    </button>
  );
}

/**
 * Count mode: one row per SKU in shelf order with an oversized DEPO field,
 * and nothing else to read. Enter on a figure that matches the shelf
 * confirms it and moves down; typing the shelf count corrects it, saved and
 * synced to the Sheet exactly as anywhere else.
 */
function CountTable({ wide, items, byBox, verified, thBase, empty, onStock, onSaved, onConfirm, onToggleVerified, onOpen }: {
  wide: boolean;
  items: InventoryItem[];
  byBox: boolean;
  verified: Set<string>;
  thBase: string;
  empty: { message: string; actions: Array<{ label: string; onClick: () => void }> } | null;
  onStock: (sku: string, next: number) => void;
  onSaved: (save: DepoSave) => void;
  onConfirm: (sku: string) => void;
  onToggleVerified: (sku: string) => void;
  onOpen: (sku: string) => void;
}) {
  // In box order, each box is labelled once and boxes are ruled apart.
  const boxStarts = (i: number) => byBox && (i === 0 || items[i - 1].box_no !== items[i].box_no);
  const productOf = (i: InventoryItem) => displayName(i.group_name);
  const labelOf = (i: InventoryItem) => `${productOf(i)} ${i.variant_label || ''}`.trim();

  const nothing = items.length === 0 && (
    empty ? <EmptyState {...empty} /> : <span className="inline-flex items-center gap-2 text-sm text-ink-2"><Spinner /> Loading inventory…</span>
  );

  if (wide) {
    return (
      <div className="overflow-clip rounded-lg border border-line bg-surface">
        <table className="w-full border-separate border-spacing-0">
          <thead>
            <tr className="text-left">
              <th className={`${thBase} w-[120px] pl-4`}><ColHead label="Box" caption="shelf order" /></th>
              <th className={thBase}><ColHead label="Product" caption="Name and SKU" /></th>
              <th className={`${thBase} depo-band w-[300px] !border-b-2 !border-b-kraft pr-4 text-right`}>
                <span className="flex items-center justify-end gap-1.5 text-[13px] font-semibold text-kraft">
                  <IconPencil size={13} /> DEPO
                </span>
                <span className="block text-[11.5px] text-ink-3">on the shelf</span>
              </th>
              <th className={`${thBase} w-[150px] pr-4 text-right`}><ColHead label="Checked" caption="Enter or tick" /></th>
            </tr>
          </thead>
          <tbody>
            {items.map((item, i) => {
              const on = verified.has(item.sku);
              const ruled = boxStarts(i) && i > 0;
              const td = `border-b border-line-soft px-3 py-2.5 ${ruled ? 'border-t-2 border-t-line' : ''}`;
              return (
                <tr key={item.sku} className={on ? 'bg-[color-mix(in_oklab,var(--ok)_6%,transparent)]' : ''}>
                  <td className={`${td} pl-4 align-middle`}>
                    {item.box_no
                      ? (!byBox || boxStarts(i)) && <span className="font-mono text-lg font-semibold text-ink">#{item.box_no}</span>
                      : <span className="text-xs text-ink-3">No box</span>}
                  </td>
                  <td className={td}>
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => onOpen(item.sku)}
                      className="block max-w-full truncate text-left text-sm font-semibold text-ink transition-colors hover:text-kraft"
                    >
                      {productOf(item)}
                      {item.variant_label && <span className="font-medium text-ink-2"> · {item.variant_label}</span>}
                    </button>
                    <p className="mt-0.5 text-xs"><SkuLink sku={item.sku} onOpen={onOpen} /></p>
                  </td>
                  <td className={`${td} depo-band pr-4 text-right`}>
                    <StockAdjuster
                      large
                      sku={item.sku}
                      label={labelOf(item)}
                      value={item.shop_stock || 0}
                      onChange={onStock}
                      onSaved={onSaved}
                      onConfirm={onConfirm}
                    />
                  </td>
                  <td className={`${td} pr-4 text-right`}>
                    <VerifyToggle sku={item.sku} on={on} onToggle={onToggleVerified} />
                  </td>
                </tr>
              );
            })}
            {items.length === 0 && (
              <tr><td colSpan={4} className="px-4 py-16 text-center">{nothing}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {items.map((item, i) => {
        const on = verified.has(item.sku);
        return (
          <div key={item.sku}>
            {byBox && boxStarts(i) && (
              <p className={`mb-1.5 font-mono text-base font-semibold text-ink ${i === 0 ? '' : 'mt-4'}`}>
                {item.box_no ? `#${item.box_no}` : <span className="font-sans text-sm text-ink-3">No box</span>}
              </p>
            )}
            <div className={`rounded-lg border bg-surface p-3 ${on ? 'border-[color-mix(in_oklab,var(--ok)_45%,var(--line))]' : 'border-line'}`}>
              <div className="flex items-start justify-between gap-3">
                <button type="button" onClick={() => onOpen(item.sku)} aria-haspopup="dialog" className="min-w-0 text-left">
                  <p className="truncate text-sm font-semibold text-ink">{productOf(item)}</p>
                  <p className="flex items-center gap-2 text-xs text-ink-2">
                    {item.variant_label && <span className="truncate">{item.variant_label}</span>}
                    <span className="code truncate">{item.sku}</span>
                    {!byBox && <BoxBadge box={item.box_no} />}
                  </p>
                </button>
                <VerifyToggle sku={item.sku} on={on} onToggle={onToggleVerified} />
              </div>
              <div className="depo-band -mx-3 -mb-3 mt-3 rounded-b-lg border-t border-line-soft px-3 py-3">
                <StockAdjuster
                  block
                  sku={item.sku}
                  label={labelOf(item)}
                  value={item.shop_stock || 0}
                  onChange={onStock}
                  onSaved={onSaved}
                  onConfirm={onConfirm}
                />
              </div>
            </div>
          </div>
        );
      })}
      {items.length === 0 && <div className="py-14 text-center">{nothing}</div>}
    </div>
  );
}

/**
 * What the stock is worth at cost. Not a filter: it covers the whole
 * catalogue, so it sits beside the status tiles rather than among them.
 */
function StockValueTile({ value, loading, onShowUnpriced }: {
  value: { total: number; depo: number; fba: number; priced: number; unpriced: InventoryItem[] };
  loading: boolean;
  onShowUnpriced: () => void;
}) {
  const shell = 'flex items-center gap-3 border-t border-line-soft px-4 py-2.5 xl:min-w-0 xl:flex-[1.5] xl:border-l xl:border-t-0';
  if (!loading && value.priced === 0) {
    return (
      <div className={shell} title="Add a unit cost in any SKU's details, or import them with npm run workbook:import-costs">
        <span aria-hidden className="type-wide min-w-[2.5ch] text-2xl font-semibold leading-none text-ink-3 opacity-50">£</span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-ink-2">Set unit costs</span>
          <span className="block truncate text-xs text-ink-3">to see what the stock is worth</span>
        </span>
      </div>
    );
  }
  const breakdown = `DEPO ${gbp(value.depo)} · FBA ${gbp(value.fba)}`;
  const unpriced = value.unpriced.length;
  return (
    <div
      className={shell}
      title={`(DEPO + FBA) × unit cost, all products.${unpriced ? ` ${plural(unpriced, 'SKU')} with stock ${unpriced === 1 ? 'has' : 'have'} no unit cost and ${unpriced === 1 ? 'counts' : 'count'} as £0.` : ''}`}
    >
      <span className="type-wide text-2xl font-semibold leading-none text-ink">{loading ? '–' : gbp(value.total)}</span>
      <span className="min-w-0">
        <span className="flex items-baseline gap-2">
          <span className="truncate text-sm font-semibold text-ink-2">Stock value</span>
          {!loading && unpriced > 0 && (
            <button
              type="button"
              onClick={onShowUnpriced}
              aria-haspopup="dialog"
              title={`Show the ${unpriced === 1 ? 'SKU' : 'SKUs'} without a unit cost`}
              className="shrink-0 rounded text-xs font-medium text-[color-mix(in_oklab,var(--low)_75%,var(--ink-3))] underline decoration-dotted underline-offset-2 transition-colors hover:text-low hover:decoration-solid"
            >
              {plural(unpriced, 'SKU')} unpriced
            </button>
          )}
        </span>
        <span className="block truncate text-xs text-ink-3">{loading ? 'at cost' : breakdown}</span>
      </span>
    </div>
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

function TotalCell({ total, threshold, strong }: { total: number; threshold: number; strong?: boolean }) {
  // Zero is muted rather than red: the row's Out pill already says it.
  const s = statusOf(total, threshold);
  const color = s === 'out' ? ZERO : s === 'low' ? 'text-low' : 'text-ink';
  return (
    <span className={`text-sm ${strong ? 'font-bold' : 'font-semibold'} ${color}`}>
      <Flash value={total} />
    </span>
  );
}

/** A SKU code that opens its details. */
function SkuLink({ sku, onOpen }: { sku: string; onOpen: (sku: string) => void }) {
  return (
    <button
      type="button"
      onClick={e => { e.stopPropagation(); onOpen(sku); }}
      aria-haspopup="dialog"
      aria-label={`${sku}, show details`}
      title="Show details"
      className="code rounded text-ink-2 underline-offset-2 transition-colors hover:text-kraft hover:underline focus-visible:outline-none focus-visible:shadow-[0_0_0_1px_var(--kraft)]"
    >
      {sku}
    </button>
  );
}

/** Where a family lives: its box when the variations share one, else how many. */
function FamilyBoxes({ items }: { items: InventoryItem[] }) {
  const boxes = boxesOf(items).sort(compareBox);
  if (boxes.length === 0) return null;
  if (boxes.length === 1) return <BoxBadge box={boxes[0]} />;
  return (
    <span className="font-mono text-[11px] text-ink-3" title={`Boxes ${boxes.map(b => `#${b}`).join(', ')}`}>
      #{boxes[0]} +{boxes.length - 1}
    </span>
  );
}

/** A product family as a whole, before filters: size and how many SKUs are out or low. */
type FamilyStats = { size: number; out: number; low: number };

function GroupRows({ group, fam, open, showShopify, showEbay, onToggle, onStock, onSaved, onRenamed, onOpen }: {
  group: ProductGroup;
  fam: FamilyStats;
  open: boolean;
  showShopify: boolean;
  showEbay: boolean;
  onToggle: (key: string) => void;
  onStock: (sku: string, next: number) => void;
  onSaved: (save: DepoSave) => void;
  onRenamed: (key: string, name: string, isOverride: boolean) => void;
  onOpen: (sku: string) => void;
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
                onOpen={family ? undefined : () => onOpen(only.sku)}
              />
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2">
                {family ? (
                  <>
                    <span>{partial ? `${group.items.length} of ${fam.size} variations` : `${fam.size} variations`}</span>
                    <FamilyBoxes items={group.items} />
                    {fam.out > 0 && <Chip tone="out">{fam.out} out</Chip>}
                    {fam.low > 0 && <Chip tone="low">{fam.low} low</Chip>}
                  </>
                ) : (
                  <>
                    <SkuLink sku={only.sku} onOpen={onOpen} />
                    <BoxBadge box={only.box_no} />
                  </>
                )}
              </p>
            </div>
          </div>
        </td>

        <td className={`${td} text-right`}>
          <FbaFigure b={sumBreakdown(group.items)}><Num value={group.fba} /></FbaFigure>
        </td>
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
        <td className={`${td} text-right`}><TotalCell total={group.total} threshold={group.threshold} strong /></td>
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
              {/* The SKU below is the keyboard route to the same details. */}
              <button
                type="button"
                tabIndex={-1}
                onClick={() => onOpen(item.sku)}
                className="block max-w-full truncate text-left text-sm font-medium text-ink transition-colors hover:text-kraft"
              >
                {item.variant_label || <span className="italic text-ink-3">Unlabelled</span>}
              </button>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-ink-2">
                <SkuLink sku={item.sku} onOpen={onOpen} />
                <BoxBadge box={item.box_no} />
              </p>
            </td>
            <td className={`${td} text-right`}>
              <FbaFigure b={sumBreakdown([item])}><Num value={item.fba_quantity || 0} /></FbaFigure>
            </td>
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
            <td className={`${td} text-right`}><TotalCell total={total} threshold={thresholdOf(item)} /></td>
            <td className={`${td} pr-4`}><StatusPill status={itemStatus(item)} /></td>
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

/**
 * The per-channel stock figures, laid out for a narrow screen.
 *
 * On mobile these numbers previously had nowhere to live — the desktop table
 * is hidden below `md`, so FBA, Shopify and eBay were only reachable by
 * rotating the phone. Each figure gets its own labelled cell here, sized to
 * stay on one line in iPhone portrait even with four channels shown.
 */
function MetricStrip({ fba, inbound, shop, shopify, ebay, showShopify, showEbay }: {
  fba: number;
  inbound: number;
  shop: number;
  shopify: number;
  ebay: number;
  showShopify: boolean;
  showEbay: boolean;
}) {
  const cells: Array<{ label: string; value: number; depo?: boolean; note?: string }> = [
    { label: 'FBA', value: fba, note: inbound > 0 ? `${count(inbound)} in` : undefined },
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
          <p className={`truncate text-[11px] font-semibold ${cell.depo ? 'text-kraft' : 'text-ink-3'}`}>
            {cell.label}
            {cell.note && <span className="ml-1 font-semibold text-transfer" title="Of which on its way to Amazon">{cell.note}</span>}
          </p>
          <p className={`truncate text-sm font-semibold ${cell.value === 0 ? ZERO : 'text-ink'}`}>
            {count(cell.value)}
          </p>
        </div>
      ))}
    </div>
  );
}

function MobileCard({ group, fam, open, showShopify, showEbay, onToggle, onStock, onSaved, onOpen }: {
  group: ProductGroup;
  fam: FamilyStats;
  open: boolean;
  showShopify: boolean;
  showEbay: boolean;
  onToggle: (key: string) => void;
  onStock: (sku: string, next: number) => void;
  onSaved: (save: DepoSave) => void;
  onOpen: (sku: string) => void;
}) {
  const only = group.items[0];
  const family = fam.size > 1;
  const name = displayName(group.name);
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface">
      {/* A family's header opens its variations; a single product's opens its details. */}
      <button
        onClick={() => (family ? onToggle(group.key) : onOpen(only.sku))}
        aria-expanded={family ? open : undefined}
        aria-haspopup={family ? undefined : 'dialog'}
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
              {family ? <FamilyBoxes items={group.items} /> : <BoxBadge box={only.box_no} />}
              {fam.out > 0 && family && <Chip tone="out">{fam.out} out</Chip>}
              {fam.low > 0 && family && <Chip tone="low">{fam.low} low</Chip>}
            </p>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="type-wide text-xl font-semibold leading-none"><TotalCell total={group.total} threshold={group.threshold} strong /></p>
          <div className="mt-1.5"><StatusPill status={group.status} /></div>
        </div>
      </button>

      <MetricStrip
        fba={group.fba}
        inbound={group.items.reduce((n, i) => n + (i.fba_inbound || 0), 0)}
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
                  <button type="button" onClick={() => onOpen(item.sku)} aria-haspopup="dialog" className="min-w-0 text-left">
                    <p className="truncate text-sm font-medium text-ink">{item.variant_label || item.sku}</p>
                    <p className="flex items-center gap-2 text-xs text-ink-2">
                      <span className="code truncate">{item.sku}</span>
                      <BoxBadge box={item.box_no} />
                    </p>
                  </button>
                  <div className="shrink-0 text-right">
                    <p className="text-sm"><TotalCell total={total} threshold={thresholdOf(item)} strong /></p>
                    <StatusPill status={itemStatus(item)} />
                  </div>
                </div>
                <p className="mt-2 flex gap-3 text-xs text-ink-2">
                  <span>
                    FBA <MobileFig value={item.fba_quantity || 0} />
                    {item.fba_inbound > 0 && <span className="ml-1 font-semibold text-transfer">{count(item.fba_inbound)} in</span>}
                  </span>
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
