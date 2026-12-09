'use client';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import Login from '@/components/Login';
import AppHeader, { PageSpinner } from '@/components/AppHeader';
import StockAdjuster from '@/components/StockAdjuster';
import GroupNameEditor from '@/components/GroupNameEditor';
import BulkReceiveModal from '@/components/BulkReceiveModal';
import SettingsDialog from '@/components/SettingsDialog';
import SyncRail, { StaleWarning, type ChannelSync } from '@/components/SyncRail';
import Toast, { type Notice, type NoticeTone } from '@/components/Toast';
import {
  IconChevron, IconCollapse, IconExpand, IconPallet, IconPencil, IconSearch,
  IconSettings, IconSortAsc, IconSortDesc, IconX, Spinner,
} from '@/components/Icons';
import {
  type InventoryItem, type Channel, type StatusFilter, type Status, type ProductGroup,
  LOW_STOCK_THRESHOLD, statusOf, totalStock, buildGroups,
} from '@/lib/inventory-view';
import { count, formatWhen, plural } from '@/lib/format';
import { useNow } from '@/lib/use-now';

type SortKey = 'name-asc' | 'name-desc' | 'stock-asc' | 'stock-desc';

/** GET /api/sheets/status — see src/lib/sheets/sync.ts. */
type SheetStatus = {
  state: 'off' | 'misconfigured' | 'ready';
  configError: string | null;
  spreadsheetUrl: string | null;
  spreadsheetTitle: string | null;
  lastRun: { ok: boolean; error: string | null; createdAt: string } | null;
  lastSuccessAt: string | null;
  pendingCount: number;
  oldestPendingAt: string | null;
};

/** Queued edits older than this mean the background write is stuck. */
const SHEET_PENDING_WARN_MS = 60_000;

const SORTS: Array<{ key: SortKey; label: string }> = [
  { key: 'name-asc', label: 'Name A–Z' },
  { key: 'name-desc', label: 'Name Z–A' },
  { key: 'stock-asc', label: 'Lowest stock first' },
  { key: 'stock-desc', label: 'Highest stock first' },
];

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

/** A read-only channel figure. Zero stays legible — it is information. */
function Num({ value }: { value: number }) {
  return (
    <span className={`text-sm ${value === 0 ? 'text-ink-3' : 'font-medium text-ink-2'}`}>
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
  const [sort, setSort] = useState<SortKey>('name-asc');
  const [shopifyConnected, setShopifyConnected] = useState(false);
  const [ebayConnected, setEbayConnected] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showReceive, setShowReceive] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [deductAmazon, setDeductAmazon] = useState(true);
  const [sheetStatus, setSheetStatus] = useState<SheetStatus | null>(null);
  const [sheetLoading, setSheetLoading] = useState(false);

  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  /** "Sync" on the Google Sheet segment: a full reconciliation, awaited. */
  async function triggerSheetSync() {
    setSheetLoading(true);
    progress('Writing stock to the Google Sheet…');
    try {
      const res = await fetch('/api/sheets/sync', { method: 'POST' });
      const body = await res.json().catch(() => ({}));
      if (res.status === 202) {
        flash(body.reason ? `Sheet: ${body.reason}` : 'Sheet sync queued', 6000);
      } else if (!res.ok) {
        throw new Error(body.error || 'Sheet sync failed');
      } else {
        const bits = [`${body.cellsWritten || 0} cells in ${body.rowsChanged || 0} rows`];
        if (body.unmatchedRows) bits.push(`${body.unmatchedRows} unmatched`);
        if (body.unlistedSkus) bits.push(`${body.unlistedSkus} stocked SKUs not in the sheet`);
        if (body.outsideValuation) bits.push(`${body.outsideValuation} rows outside valuation`);
        flash(`Sheet updated — ${bits.join(' · ')}`, 8000);
      }
    } catch (e) {
      flash(e instanceof Error ? e.message : 'Sheet sync failed', 15000, 'error');
    }
    await fetchSheetStatus();
    setSheetLoading(false);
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
  async function runAmazonStockRefresh() {
    setAmazonLoading(true);
    progress('Refreshing Amazon stock…');

    try {
      const res = await fetch('/api/sync');
      const body = await res.json().catch(() => ({}));

      if (!res.ok) {
        throw new Error(
          body.error === 'NO_SKUS'
            ? 'No Amazon SKUs known yet — run a Full refresh first.'
            : body.message || body.error || 'Sync failed'
        );
      }

      await fetchInventory();
      refreshSheetStatusSoon();
      const seconds = ((body.elapsedMs || 0) / 1000).toFixed(1);
      const bits = [`${body.updated || 0} SKUs in ${seconds}s`];
      if (body.failedBatches) bits.push(`${body.failedBatches} batch(es) failed`);
      flash(`Amazon stock refreshed — ${bits.join(', ')}`);
    } catch (e) {
      flash(e instanceof Error ? e.message : 'Sync failed', 15000, 'error');
    }

    setAmazonLoading(false);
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
    } catch (e) {
      flash(e instanceof Error ? e.message : 'Sync failed', 15000, 'error');
    }

    setFullSyncLoading(false);
  }

  async function triggerShopifySync() {
    setShopifyLoading(true);
    progress('Syncing Shopify…');
    try {
      const res = await fetch('/api/sync/shopify');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Sync failed');
      await fetchInventory();
      refreshSheetStatusSoon();
      flash(`Synced ${body.upserted || 0} variants across ${body.grouped || 0} products`);
    } catch (e) {
      flash(e instanceof Error ? e.message : 'Sync failed', 5000, 'error');
    }
    setShopifyLoading(false);
  }

  async function triggerEbaySync() {
    setEbayLoading(true);
    progress('Syncing eBay…');
    try {
      const res = await fetch('/api/sync/ebay');
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || body.error || 'Sync failed');
      await fetchInventory();
      refreshSheetStatusSoon();

      const bits = [`${body.matched || 0} matched`];
      if (body.unmatchedCount) bits.push(`${body.unmatchedCount} unmatched`);
      if (body.duplicateCount) bits.push(`${body.duplicateCount} on multiple listings`);
      if (body.clearedStale) bits.push(`${body.clearedStale} cleared`);
      flash(`eBay: ${bits.join(', ')} of ${body.listingsReturned || 0} listings`, 9000);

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
    } catch (e) {
      flash(e instanceof Error ? e.message : 'Sync failed', 15000, 'error');
    }
    setEbayLoading(false);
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

  /** Variations per product before any filter, so a filtered family still renders as one. */
  const familySize = useMemo(
    () => new Map(allGroups.map(g => [g.key, g.items.length])),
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
  const filtering = query !== '' || statusFilter !== 'all';

  const groups = useMemo(() => {
    // Filter SKUs first, then group what is left: a search for "15cm" or the
    // Out of stock filter shows just the matching variations of each family.
    const visible = channelItems.filter(i => {
      if (statusFilter !== 'all' && statusOf(totalStock(i)) !== statusFilter) return false;
      if (!query) return true;
      return (
        i.group_name.toLowerCase().includes(query) ||
        i.sku.toLowerCase().includes(query) ||
        (i.variant_label || '').toLowerCase().includes(query) ||
        (i.product_name || '').toLowerCase().includes(query)
      );
    });

    const list = buildGroups(visible);
    const byStock = (a: InventoryItem, b: InventoryItem) => totalStock(a) - totalStock(b);
    switch (sort) {
      case 'name-desc':
        list.reverse();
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
    return list;
  }, [channelItems, statusFilter, query, sort]);

  const families = groups.filter(g => (familySize.get(g.key) || 0) > 1);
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
  const syncChannels: ChannelSync[] = [
    {
      key: 'amazon',
      name: 'Amazon FBA',
      connected: true,
      lastSync: lastSync.amazon,
      busy: anyAmazonBusy,
      staleDays: amazonStaleDays,
      onSync: runAmazonStockRefresh,
      syncTitle: 'Refresh Amazon stock levels — takes a couple of seconds',
      secondary: {
        label: 'Full refresh',
        busy: fullSyncLoading,
        title: 'Full Amazon refresh: listings, variation families and inbound shipments. Reuses a listings report from the last few hours when there is one, so it is usually quick. Shift-click to force Amazon to build a brand-new report, which takes several minutes — keep this tab open.',
        onClick: e => runAmazonSync({ fresh: e.shiftKey }),
      },
    },
    {
      key: 'shopify',
      name: 'Shopify',
      connected: shopifyConnected,
      installHref: '/api/shopify/install',
      lastSync: lastSync.shopify,
      busy: shopifyLoading,
      onSync: triggerShopifySync,
      syncTitle: 'Refresh Shopify stock',
    },
    {
      key: 'ebay',
      name: 'eBay',
      connected: ebayConnected,
      installHref: '/api/ebay/install',
      lastSync: lastSync.ebay,
      busy: ebayLoading,
      onSync: triggerEbaySync,
      syncTitle: 'Refresh eBay stock',
    },
  ];

  // Shown only once the sheet sync is switched on (GOOGLE_SHEETS_SYNC_ENABLED).
  if (sheetStatus && sheetStatus.state !== 'off') {
    const lastRun = sheetStatus.lastRun;
    const pendingAge = sheetStatus.oldestPendingAt
      ? now - new Date(sheetStatus.oldestPendingAt).getTime()
      : 0;
    const issue: ChannelSync['issue'] = sheetStatus.configError
      ? { tone: 'error', text: 'Not configured', detail: sheetStatus.configError }
      : lastRun && !lastRun.ok
        ? {
            tone: 'error',
            text: `Failed ${formatWhen(new Date(lastRun.createdAt), new Date(now))}`,
            detail: lastRun.error || undefined,
          }
        : sheetStatus.pendingCount > 0 && pendingAge > SHEET_PENDING_WARN_MS
          ? {
              tone: 'warn',
              text: `${plural(sheetStatus.pendingCount, 'edit')} waiting`,
              detail: 'These DEPO changes have not reached the sheet yet. Press Sync to write them now.',
            }
          : null;

    syncChannels.push({
      key: 'sheet',
      name: 'Google Sheet',
      subtitle: sheetStatus.spreadsheetTitle,
      connected: true,
      lastSync: sheetStatus.lastSuccessAt ? new Date(sheetStatus.lastSuccessAt) : null,
      busy: sheetLoading,
      issue,
      onSync: triggerSheetSync,
      syncTitle: 'Write current DEPO, Shopify and FBA figures to the Google Sheet now, and refresh its Sync_Audit tab',
      link: sheetStatus.spreadsheetUrl
        ? { label: 'Open', href: sheetStatus.spreadsheetUrl, title: 'Open the spreadsheet in Google Sheets' }
        : undefined,
    });
  }

  const tiles: Array<{ key: StatusFilter; value: number; label: string; sub: string; text: string; bar: string }> = [
    { key: 'all', value: stats.skus, label: 'All SKUs', sub: plural(stats.products, 'product'), text: 'text-ink', bar: 'bg-kraft' },
    { key: 'in', value: stats.inStock, label: 'In stock', sub: `Over ${LOW_STOCK_THRESHOLD} units`, text: 'text-ok', bar: 'bg-ok' },
    { key: 'low', value: stats.low, label: 'Low stock', sub: `1–${LOW_STOCK_THRESHOLD} units`, text: 'text-low', bar: 'bg-low' },
    { key: 'out', value: stats.out, label: 'Out of stock', sub: 'No units left', text: 'text-out', bar: 'bg-out' },
  ];

  function clearFilters() {
    setSearchQuery('');
    setStatusFilter('all');
  }

  function sortBy(column: 'name' | 'stock') {
    if (column === 'name') setSort(sort === 'name-asc' ? 'name-desc' : 'name-asc');
    else setSort(sort === 'stock-asc' ? 'stock-desc' : 'stock-asc');
  }

  const emptyMessage = fetching
    ? null
    : allGroups.length === 0
      ? 'No products yet. Run a full Amazon refresh or a Shopify sync to import the catalogue.'
      : 'Nothing matches these filters.';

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

        <div className="flex flex-col gap-3 lg:flex-row lg:items-stretch">
          <div className="min-w-0 flex-1">
            <SyncRail channels={syncChannels} now={now} />
          </div>
          <button
            onClick={() => setShowReceive(true)}
            className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-kraft px-5 text-sm font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong sm:self-end lg:h-auto lg:self-stretch"
          >
            <IconPallet size={18} />
            Receive delivery
          </button>
        </div>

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

            <label className="relative flex h-9 items-center rounded-md border border-line bg-surface pl-2.5 text-[13px] text-ink-2 focus-within:border-kraft focus-within:shadow-[0_0_0_1px_var(--kraft)]">
              <span className="mr-1.5 hidden sm:inline">Sort</span>
              <select
                value={sort}
                onChange={e => setSort(e.target.value as SortKey)}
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

        <div className="mb-2 hidden items-center justify-between gap-4 text-[13px] text-ink-2 md:flex">
          <p aria-live="polite">
            {fetching ? 'Loading inventory…' : (
              <>
                Showing {plural(groups.length, 'product')}
                {filtering && <> of {count(allGroups.length)}</>}
                {filtering && (
                  <button onClick={clearFilters} className="ml-3 font-semibold text-kraft hover:underline">
                    Clear filters
                  </button>
                )}
              </>
            )}
          </p>
          <p className="flex items-center gap-1.5 text-ink-3">
            <IconPencil size={13} className="text-kraft" />
            DEPO: type a count or use <kbd className="rounded border border-line px-1 text-[11px]">↑</kbd>
            <kbd className="rounded border border-line px-1 text-[11px]">↓</kbd>
            (Shift for 10). <kbd className="rounded border border-line px-1 text-[11px]">Enter</kbd> saves and moves down.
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
                <th className={`${thBase} depo-band w-[188px] !border-b-2 !border-b-kraft pr-4 text-right`}>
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
                <th className={`${thBase} w-[112px] pr-4`}><ColHead label="Status" caption="per SKU" /></th>
              </tr>
            </thead>
            <tbody>
              {groups.map(group => (
                <GroupRows
                  key={group.key}
                  group={group}
                  family={(familySize.get(group.key) || 1) > 1}
                  familySize={familySize.get(group.key) || group.items.length}
                  open={filtering || expanded.has(group.key)}
                  showShopify={showShopify}
                  showEbay={showEbay}
                  onToggle={toggle}
                  onStock={applyStock}
                  onRenamed={applyGroupName}
                />
              ))}
              {groups.length === 0 && (
                <tr>
                  <td colSpan={colSpan} className="px-4 py-16 text-center">
                    {fetching ? (
                      <span className="inline-flex items-center gap-2 text-sm text-ink-2"><Spinner /> Loading inventory…</span>
                    ) : (
                      <EmptyState message={emptyMessage!} onClear={filtering ? clearFilters : undefined} />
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
              family={(familySize.get(group.key) || 1) > 1}
              open={filtering || expanded.has(group.key)}
              showShopify={showShopify}
              showEbay={showEbay}
              onToggle={toggle}
              onStock={applyStock}
            />
          ))}
          {groups.length === 0 && (
            <div className="py-14 text-center">
              {fetching
                ? <span className="inline-flex items-center gap-2 text-sm text-ink-2"><Spinner /> Loading inventory…</span>
                : <EmptyState message={emptyMessage!} onClear={filtering ? clearFilters : undefined} />}
            </div>
          )}
        </div>
      </main>

      <Toast notice={notice} onDismiss={() => setNotice(null)} />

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

function EmptyState({ message, onClear }: { message: string; onClear?: () => void }) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-2">{message}</p>
      {onClear && (
        <button
          onClick={onClear}
          className="rounded-md border border-line bg-raised px-3 py-1.5 text-sm font-semibold text-ink hover:border-kraft"
        >
          Clear filters
        </button>
      )}
    </div>
  );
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
      <span className={`w-[106px] text-center text-sm font-semibold ${value === 0 ? 'text-ink-3' : 'text-ink'}`}>
        <Flash value={value} />
      </span>
      <span className="w-[52px]" />
    </span>
  );
}

function TotalCell({ total, strong }: { total: number; strong?: boolean }) {
  const s = statusOf(total);
  const color = s === 'out' ? 'text-out' : s === 'low' ? 'text-low' : 'text-ink';
  return (
    <span className={`text-sm ${strong ? 'font-bold' : 'font-semibold'} ${color}`}>
      <Flash value={total} />
    </span>
  );
}

function GroupRows({ group, family, familySize, open, showShopify, showEbay, onToggle, onStock, onRenamed }: {
  group: ProductGroup;
  /** More than one variation exists, even if a filter currently shows fewer. */
  family: boolean;
  familySize: number;
  open: boolean;
  showShopify: boolean;
  showEbay: boolean;
  onToggle: (key: string) => void;
  onStock: (sku: string, next: number) => void;
  onRenamed: (key: string, name: string, isOverride: boolean) => void;
}) {
  const only = group.items[0];
  const td = 'border-b border-line-soft px-3';
  const partial = group.items.length < familySize;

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
                isOverride={group.nameIsOverride}
                onSaved={onRenamed}
              />
              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2">
                {family ? (
                  <>
                    <span>{partial ? `${group.items.length} of ${familySize} variations` : `${familySize} variations`}</span>
                    {group.outCount > 0 && <Chip tone="out">{group.outCount} out</Chip>}
                    {group.lowCount > 0 && <Chip tone="low">{group.lowCount} low</Chip>}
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
            : <StockAdjuster sku={only.sku} label={group.name} value={only.shop_stock || 0} onChange={onStock} />}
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
                label={`${group.name} ${item.variant_label || ''}`.trim()}
                value={item.shop_stock || 0}
                onChange={onStock}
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
          <p className={`truncate text-sm font-semibold ${cell.value === 0 ? 'text-ink-3' : cell.depo ? 'text-ink' : 'text-ink-2'}`}>
            {count(cell.value)}
          </p>
        </div>
      ))}
    </div>
  );
}

function MobileCard({ group, family, open, showShopify, showEbay, onToggle, onStock }: {
  group: ProductGroup;
  family: boolean;
  open: boolean;
  showShopify: boolean;
  showEbay: boolean;
  onToggle: (key: string) => void;
  onStock: (sku: string, next: number) => void;
}) {
  const only = group.items[0];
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
            <p className="truncate text-sm font-semibold text-ink">{group.name}</p>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2">
              {family ? <span>{group.items.length} variations</span> : <span className="code">{only.sku}</span>}
              {group.outCount > 0 && family && <Chip tone="out">{group.outCount} out</Chip>}
              {group.lowCount > 0 && family && <Chip tone="low">{group.lowCount} low</Chip>}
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
          <StockAdjuster block sku={only.sku} label={group.name} value={only.shop_stock || 0} onChange={onStock} />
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
                  <span>FBA <span className="font-semibold text-ink">{count(item.fba_quantity || 0)}</span></span>
                  {showShopify && <span>Shopify <span className="font-semibold text-ink">{count(item.shopify_quantity || 0)}</span></span>}
                  {showEbay && <span>eBay <span className="font-semibold text-ink">{count(item.ebay_quantity || 0)}</span></span>}
                </p>
                <div className="mt-2.5">
                  <StockAdjuster
                    block
                    sku={item.sku}
                    label={`${group.name} ${item.variant_label || ''}`.trim()}
                    value={item.shop_stock || 0}
                    onChange={onStock}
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
