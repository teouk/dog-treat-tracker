'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from 'next-auth/react';
import Login from '@/components/Login';
import AppHeader, { PageSpinner } from '@/components/AppHeader';
import {
  IconAlert, IconChevron, IconPallet, IconPencil, IconReceipt, IconRefresh, IconSearch, IconTransfer, IconX, Spinner,
} from '@/components/Icons';
import type { InventoryItem } from '@/lib/inventory-view';
import {
  PERIODS, type HistoryEntry, type HistoryLine, type HistoryResponse, type Location,
  type MovementType, type PeriodKey,
} from '@/lib/history';
import { actorName, count, dayKey, formatDayHeading, formatTime, plural, signed } from '@/lib/format';

type TypeFilter = 'all' | MovementType;

const TYPES: Array<{ key: TypeFilter; label: string }> = [
  { key: 'all', label: 'All movements' },
  { key: 'delivery', label: 'Deliveries' },
  { key: 'transfer', label: 'Transfers' },
  { key: 'sale', label: 'Shop sales' },
  { key: 'manual', label: 'Manual edits' },
  { key: 'sync', label: 'Amazon syncs' },
];

/** Start of the window, in the browser's own day. */
function sinceFor(period: PeriodKey): string {
  if (period === 'all') return 'all';
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (Number(period) - 1));
  return d.toISOString();
}

function TypeBadge({ entry }: { entry: HistoryEntry }) {
  const base = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-xs font-semibold';
  if (entry.type === 'sync' && !entry.ok) {
    return <span className={`${base} bg-[color-mix(in_oklab,var(--out)_14%,transparent)] text-out`}><IconAlert size={13} />Sync failed</span>;
  }
  switch (entry.type) {
    case 'delivery':
      return <span className={`${base} bg-[color-mix(in_oklab,var(--kraft)_16%,transparent)] text-kraft`}><IconPallet size={13} />Delivery</span>;
    case 'transfer':
      return (
        <span className={`${base} bg-[color-mix(in_oklab,var(--transfer)_15%,transparent)] text-transfer`}>
          <IconTransfer size={13} />{entry.locations[1] === 'Shopify' ? 'Shopify transfer' : 'FBA transfer'}
        </span>
      );
    case 'sale':
      return <span className={`${base} bg-[color-mix(in_oklab,var(--ok)_14%,transparent)] text-ok`}><IconReceipt size={13} />Shop sale</span>;
    case 'manual':
      return <span className={`${base} bg-raised text-ink-2 shadow-[inset_0_0_0_1px_var(--line)]`}><IconPencil size={13} />Manual edit</span>;
    case 'sync':
      return <span className={`${base} bg-[color-mix(in_oklab,var(--sync)_14%,transparent)] text-sync`}><IconRefresh size={13} />Amazon sync</span>;
  }
}

function LocationChip({ loc }: { loc: Location }) {
  return (
    <span
      className={`rounded border px-1.5 py-0.5 text-[11px] font-semibold ${
        loc === 'DEPO'
          ? 'border-[color-mix(in_oklab,var(--kraft)_55%,var(--line))] text-kraft'
          : 'border-line text-ink-2'
      }`}
    >
      {loc}
    </span>
  );
}

function Locations({ entry }: { entry: HistoryEntry }) {
  return (
    <span className="inline-flex items-center gap-1.5" aria-label={entry.locations.join(' to ')}>
      <LocationChip loc={entry.locations[0]} />
      {entry.locations[1] && (
        <>
          <span aria-hidden className="text-ink-3">→</span>
          <LocationChip loc={entry.locations[1]} />
        </>
      )}
    </span>
  );
}

function Net({ value, ok }: { value: number; ok: boolean }) {
  if (!ok) return <span className="text-sm font-semibold text-ink-3">No change</span>;
  const color = value > 0 ? 'text-ok' : value < 0 ? 'text-out' : 'text-ink-3';
  return <span className={`type-wide text-base font-semibold ${color}`}>{signed(value)}</span>;
}

export default function HistoryPage() {
  const { status } = useSession();
  const [period, setPeriod] = useState<PeriodKey>('30');
  const [type, setType] = useState<TypeFilter>('all');
  const [query, setQuery] = useState('');
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [names, setNames] = useState<Map<string, { name: string; variant: string | null }>>(new Map());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [reload, setReload] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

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
  }, [status]);

  // Both feeds start while the session is still being checked rather than after
  // it. A signed-out visitor's requests are refused and nothing comes of them.
  const signedOut = status === 'unauthenticated';

  // Product names come from the inventory feed, so History uses exactly the
  // names shown on the Inventory page, including any renamed products.
  useEffect(() => {
    if (signedOut) return;
    let cancelled = false;
    fetch('/api/inventory')
      .then(r => r.json())
      .then((items: InventoryItem[]) => {
        if (cancelled || !Array.isArray(items)) return;
        setNames(new Map(items.map(i => [i.sku, { name: i.group_name, variant: i.variant_label }])));
      })
      .catch(() => { /* fall back to the names the history feed carries */ });
    return () => { cancelled = true; };
  }, [signedOut]);

  useEffect(() => {
    if (signedOut) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setFailed(false);
      try {
        const res = await fetch(`/api/history?since=${encodeURIComponent(sinceFor(period))}`);
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as HistoryResponse;
        if (!cancelled) setData(body);
      } catch {
        if (!cancelled) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [signedOut, period, reload]);

  const q = query.trim().toLowerCase();

  const lineName = (l: HistoryLine) => names.get(l.sku)?.name || l.name || l.sku;
  const lineVariant = (l: HistoryLine) => names.get(l.sku)?.variant ?? l.variant;
  const lineMatches = (l: HistoryLine) =>
    !!q && (
      l.sku.toLowerCase().includes(q) ||
      lineName(l).toLowerCase().includes(q) ||
      (lineVariant(l) || '').toLowerCase().includes(q)
    );

  /** Entries in the period that match the search, before the type filter. */
  const searched = useMemo(() => {
    const entries = data?.entries || [];
    if (!q) return entries;
    return entries.filter(e =>
      e.title.toLowerCase().includes(q) ||
      (e.detail || '').toLowerCase().includes(q) ||
      (e.note || '').toLowerCase().includes(q) ||
      actorName(e.by).toLowerCase().includes(q) ||
      e.lines.some(l =>
        l.sku.toLowerCase().includes(q) ||
        (names.get(l.sku)?.name || l.name || '').toLowerCase().includes(q) ||
        ((names.get(l.sku)?.variant ?? l.variant) || '').toLowerCase().includes(q)
      )
    );
  }, [data, q, names]);

  const typeCounts = useMemo(() => {
    const counts: Record<TypeFilter, number> = { all: searched.length, delivery: 0, transfer: 0, sale: 0, manual: 0, sync: 0 };
    for (const e of searched) counts[e.type]++;
    return counts;
  }, [searched]);

  const visible = useMemo(
    () => (type === 'all' ? searched : searched.filter(e => e.type === type)),
    [searched, type]
  );

  /** What the visible entries did to DEPO, the stock the business counts itself. */
  const depoFlow = useMemo(() => {
    let inUnits = 0, outUnits = 0;
    for (const e of visible) {
      if (e.measured !== 'DEPO') continue;
      for (const l of e.lines) {
        if (l.delta > 0) inUnits += l.delta;
        else outUnits += l.delta;
      }
    }
    return { inUnits, outUnits };
  }, [visible]);

  const days = useMemo(() => {
    const out: Array<{ key: string; date: Date; entries: HistoryEntry[] }> = [];
    for (const e of visible) {
      const d = new Date(e.at);
      const key = dayKey(d);
      const last = out[out.length - 1];
      if (last && last.key === key) last.entries.push(e);
      else out.push({ key, date: d, entries: [e] });
    }
    return out;
  }, [visible]);

  function toggle(id: string) {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  if (status === 'loading') return <PageSpinner />;
  if (status === 'unauthenticated') return <Login />;

  const periodLabel = PERIODS.find(p => p.key === period)?.label.toLowerCase() || '';
  const filtering = q !== '' || type !== 'all';

  return (
    <div className="min-h-screen bg-canvas">
      <AppHeader />

      <main className="mx-auto max-w-[1320px] px-4 pb-24 pt-6 sm:px-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="type-wide text-2xl font-semibold tracking-tight text-ink">Stock history</h1>
            <p className="mt-1 text-sm text-ink-2">
              Every change to DEPO and FBA stock, newest first.
            </p>
          </div>
        </div>

        <div ref={filtersRef} className="z-20 bg-canvas pb-3 pt-4 md:sticky md:top-0">
          <div role="group" aria-label="Movement type" className="flex flex-wrap gap-1.5">
            {TYPES.map(t => {
              const active = type === t.key;
              return (
                <button
                  key={t.key}
                  aria-pressed={active}
                  onClick={() => setType(active && t.key !== 'all' ? 'all' : t.key)}
                  className={`inline-flex h-9 items-center gap-2 rounded-md border px-3 text-[13px] font-semibold transition-colors ${
                    active
                      ? 'border-kraft bg-raised text-ink'
                      : 'border-line bg-surface text-ink-2 hover:text-ink'
                  }`}
                >
                  {t.label}
                  <span className={`rounded px-1.5 text-xs ${active ? 'bg-kraft text-kraft-ink' : 'bg-raised text-ink-2'}`}>
                    {loading && !data ? '–' : count(typeCounts[t.key])}
                  </span>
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
                value={query}
                onChange={e => setQuery(e.target.value)}
                onKeyDown={e => { if (e.key === 'Escape') setQuery(''); }}
                placeholder="Search product, SKU, reference or person"
                aria-label="Search history"
                className="h-9 w-full rounded-md border border-line bg-surface pl-9 pr-9 text-sm text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-kraft focus:shadow-[0_0_0_1px_var(--kraft)] [&::-webkit-search-cancel-button]:hidden"
              />
              {query && (
                <button
                  onClick={() => { setQuery(''); searchRef.current?.focus(); }}
                  className="absolute right-1.5 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-ink-3 hover:text-ink"
                  aria-label="Clear search"
                >
                  <IconX size={14} />
                </button>
              )}
            </div>

            <div role="group" aria-label="Period" className="flex h-9 items-center rounded-md border border-line bg-surface p-0.5">
              {PERIODS.map(p => (
                <button
                  key={p.key}
                  aria-pressed={period === p.key}
                  onClick={() => setPeriod(p.key)}
                  className={`h-full whitespace-nowrap rounded px-2.5 text-[13px] font-semibold transition-colors ${
                    period === p.key ? 'bg-raised text-ink shadow-[inset_0_0_0_1px_var(--line)]' : 'text-ink-2 hover:text-ink'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <p aria-live="polite" className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-ink-2">
            {loading ? (
              <span className="inline-flex items-center gap-2"><Spinner size={13} /> Loading history…</span>
            ) : data && (
              <>
                <span>{plural(visible.length, 'entry', 'entries')} in {period === 'all' ? 'all time' : period === '1' ? 'today' : `the last ${periodLabel}`}</span>
                {(depoFlow.inUnits > 0 || depoFlow.outUnits < 0) && (
                  <span>
                    DEPO <span className="font-semibold text-ok">{signed(depoFlow.inUnits)}</span> in,{' '}
                    <span className="font-semibold text-out">{signed(depoFlow.outUnits)}</span> out
                  </span>
                )}
                {filtering && (
                  <button onClick={() => { setQuery(''); setType('all'); }} className="font-semibold text-kraft hover:underline">
                    Clear filters
                  </button>
                )}
              </>
            )}
          </p>
        </div>

        {failed && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[color-mix(in_oklab,var(--out)_40%,var(--line))] bg-[color-mix(in_oklab,var(--out)_9%,var(--surface))] px-4 py-3 text-sm text-ink">
            <span>History didn’t load. Check your connection, then try again.</span>
            <button onClick={() => setReload(n => n + 1)} className="rounded-md border border-line bg-raised px-3 py-1.5 font-semibold hover:border-kraft">
              Try again
            </button>
          </div>
        )}

        {!loading && !failed && data && visible.length === 0 && (
          <div className="rounded-lg border border-dashed border-line bg-surface px-6 py-14 text-center">
            {filtering ? (
              <>
                <p className="text-sm text-ink-2">No entries match these filters.</p>
                <button onClick={() => { setQuery(''); setType('all'); }} className="mt-3 rounded-md border border-line bg-raised px-3 py-1.5 text-sm font-semibold text-ink hover:border-kraft">
                  Clear filters
                </button>
              </>
            ) : (
              <>
                <p className="text-sm text-ink-2">
                  Nothing recorded {period === '1' ? 'today' : period === 'all' ? 'yet' : `in the last ${periodLabel}`}. Deliveries, DEPO edits,
                  FBA transfers and channel syncs all appear here as they happen.
                </p>
                {period !== 'all' && (
                  <button onClick={() => setPeriod('all')} className="mt-3 rounded-md border border-line bg-raised px-3 py-1.5 text-sm font-semibold text-ink hover:border-kraft">
                    Show all time
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {days.length > 0 && (
          <div className={`space-y-6 transition-opacity ${loading ? 'opacity-60' : ''}`}>
            {days.map(day => (
              <section key={day.key} aria-label={formatDayHeading(day.date)}>
                <h2 className="sticky top-[var(--filters-h,0px)] z-10 -mx-1 mb-2 flex items-baseline justify-between bg-canvas px-1 py-1.5 max-md:static">
                  <span className="type-wide text-sm font-semibold text-ink">{formatDayHeading(day.date)}</span>
                  <span className="text-xs text-ink-3">{plural(day.entries.length, 'entry', 'entries')}</span>
                </h2>
                <ol className="overflow-hidden rounded-lg border border-line bg-surface">
                  {day.entries.map((entry, i) => (
                    <EntryRow
                      key={entry.id}
                      entry={entry}
                      first={i === 0}
                      open={expanded.has(entry.id)}
                      onToggle={() => toggle(entry.id)}
                      lineName={lineName}
                      lineVariant={lineVariant}
                      lineMatches={lineMatches}
                      searching={!!q}
                    />
                  ))}
                </ol>
              </section>
            ))}
            {data?.capped && (
              <p className="text-center text-sm text-ink-2">
                This period has more history than one page shows. Pick a shorter period to see the rest.
              </p>
            )}
          </div>
        )}
      </main>
    </div>
  );
}

function EntryRow({ entry, first, open, onToggle, lineName, lineVariant, lineMatches, searching }: {
  entry: HistoryEntry;
  first: boolean;
  open: boolean;
  onToggle: () => void;
  lineName: (l: HistoryLine) => string;
  lineVariant: (l: HistoryLine) => string | null;
  lineMatches: (l: HistoryLine) => boolean;
  searching: boolean;
}) {
  const at = new Date(entry.at);
  const panelId = `entry-${entry.id}`;

  // Distinct products, matched ones first when searching.
  const ordered = searching
    ? [...entry.lines].sort((a, b) => Number(lineMatches(b)) - Number(lineMatches(a)))
    : entry.lines;
  const seen = new Set<string>();
  const products: string[] = [];
  for (const l of ordered) {
    const label = [lineName(l), lineVariant(l)].filter(Boolean).join(' ');
    if (seen.has(label)) continue;
    seen.add(label);
    products.push(label);
  }
  const shown = products.slice(0, 3);
  const more = products.length - shown.length;
  const skuCount = new Set(entry.lines.map(l => l.sku)).size;

  return (
    <li className={first ? '' : 'border-t border-line-soft'}>
      <button
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={panelId}
        className={`grid w-full grid-cols-[1fr_auto] items-start gap-x-4 gap-y-2 px-4 py-3 text-left transition-colors hover:bg-raised/50 md:grid-cols-[52px_136px_minmax(0,1fr)_150px_110px_92px_20px] md:items-center ${
          open ? 'bg-raised/50' : ''
        }`}
      >
        <span className="flex items-center gap-2 md:contents">
          <span className="text-sm font-semibold text-ink md:text-ink-2">{formatTime(at)}</span>
          <span><TypeBadge entry={entry} /></span>
        </span>

        <span className="row-span-2 self-center text-right md:order-last md:hidden">
          <Net value={entry.net} ok={entry.ok} />
          <span className="block text-xs text-ink-2">{plural(skuCount, 'SKU')}</span>
        </span>

        <span className="col-span-1 min-w-0">
          <span className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-sm font-semibold text-ink">{entry.title}</span>
            {entry.detail && <span className="text-sm text-ink-2">{entry.detail}</span>}
          </span>
          {products.length > 0 && (
            <span className="mt-0.5 block truncate text-[13px] text-ink-2">
              {shown.join(', ')}
              {more > 0 && <span className="text-ink-3"> and {more} more</span>}
            </span>
          )}
          {entry.note && !open && (
            <span className="mt-0.5 block truncate text-[13px] italic text-ink-3">“{entry.note}”</span>
          )}
          <span className="mt-2 flex items-center gap-3 text-xs text-ink-2 md:hidden">
            <Locations entry={entry} />
            <span title={entry.by || undefined}>{actorName(entry.by)}</span>
          </span>
        </span>

        <span className="hidden md:block"><Locations entry={entry} /></span>
        <span className="hidden truncate text-sm text-ink-2 md:block" title={entry.by || undefined}>{actorName(entry.by)}</span>
        <span className="hidden text-right md:block">
          <Net value={entry.net} ok={entry.ok} />
          {entry.ok && <span className="block text-xs text-ink-2">{plural(skuCount, 'SKU')}</span>}
        </span>
        <IconChevron size={16} className={`hidden text-ink-3 transition-transform md:block ${open ? 'rotate-90' : ''}`} />
      </button>

      {open && (
        <div id={panelId} className="border-t border-line-soft bg-sunken/60 px-4 py-4 md:pl-[204px]">
          <EntryDetail entry={entry} lineName={lineName} lineVariant={lineVariant} lineMatches={lineMatches} />
        </div>
      )}
    </li>
  );
}

function EntryDetail({ entry, lineName, lineVariant, lineMatches }: {
  entry: HistoryEntry;
  lineName: (l: HistoryLine) => string;
  lineVariant: (l: HistoryLine) => string | null;
  lineMatches: (l: HistoryLine) => boolean;
}) {
  const showTime = entry.type === 'manual' && entry.lines.length > 1;
  const showReason = entry.lines.some(l => l.reason);
  const where = entry.measured;

  return (
    <div className="space-y-3">
      {!entry.ok && (
        <p className="flex items-start gap-2 rounded-md border border-[color-mix(in_oklab,var(--out)_40%,var(--line))] bg-[color-mix(in_oklab,var(--out)_8%,var(--surface))] px-3 py-2 text-sm text-ink">
          <IconAlert size={15} className="mt-0.5 shrink-0 text-out" />
          <span>Nothing was changed. The sync stopped with: {entry.detail || 'no reason given'}</span>
        </p>
      )}

      <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
        <div><dt className="text-xs text-ink-3">When</dt><dd className="text-ink">{new Date(entry.at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</dd></div>
        <div><dt className="text-xs text-ink-3">By</dt><dd className="text-ink">{entry.by && entry.by !== 'cron' ? entry.by : actorName(entry.by)}</dd></div>
        {entry.ok && <div><dt className="text-xs text-ink-3">Net change</dt><dd className="font-semibold text-ink">{signed(entry.net)} units in {where}</dd></div>}
        {entry.type === 'sale' && <div><dt className="text-xs text-ink-3">Orders</dt><dd className="text-ink">{entry.detail}</dd></div>}
        {entry.type === 'transfer' && <div><dt className="text-xs text-ink-3">Shipment</dt><dd className="text-ink">{entry.detail}</dd></div>}
      </dl>

      {entry.note && (
        <div className="rounded-md border-l-2 border-kraft bg-surface px-3 py-2">
          <p className="text-xs text-ink-3">Delivery note</p>
          <p className="mt-0.5 whitespace-pre-line text-sm text-ink">{entry.note}</p>
        </div>
      )}

      {entry.ok && entry.lines.length === 0 && (
        <p className="text-sm text-ink-2">
          {entry.type === 'sync' && entry.detail?.includes('listings')
            ? 'A full refresh updates listings and variation families; quantity changes from it are not itemised here.'
            : 'No quantities changed.'}
        </p>
      )}

      {entry.lines.length > 0 && (
        <div className="overflow-x-auto rounded-md border border-line bg-surface">
          <table className="w-full min-w-[560px] border-separate border-spacing-0 text-sm">
            <thead>
              <tr className="text-left text-[13px] text-ink-2">
                <th className="border-b border-line bg-raised px-3 py-2 font-semibold">Product</th>
                <th className="border-b border-line bg-raised px-3 py-2 font-semibold">SKU</th>
                {showTime && <th className="border-b border-line bg-raised px-3 py-2 font-semibold">Time</th>}
                <th className="border-b border-line bg-raised px-3 py-2 text-right font-semibold">{where} before</th>
                <th className="border-b border-line bg-raised px-3 py-2 text-right font-semibold">Change</th>
                <th className="border-b border-line bg-raised px-3 py-2 text-right font-semibold">{where} after</th>
                {showReason && <th className="border-b border-line bg-raised px-3 py-2 font-semibold">Reason</th>}
              </tr>
            </thead>
            <tbody>
              {entry.lines.map((l, i) => {
                const hit = lineMatches(l);
                const variant = lineVariant(l);
                return (
                    <tr key={`${l.sku}-${i}`} className={hit ? 'bg-[color-mix(in_oklab,var(--kraft)_10%,transparent)]' : ''}>
                      <td className="border-b border-line-soft px-3 py-2">
                        <span className="font-medium text-ink">{lineName(l)}</span>
                        {variant && <span className="text-ink-2"> {variant}</span>}
                      </td>
                      <td className="code border-b border-line-soft px-3 py-2 text-ink-2">{l.sku}</td>
                      {showTime && <td className="border-b border-line-soft px-3 py-2 text-ink-2">{formatTime(new Date(l.at))}</td>}
                      <td className="border-b border-line-soft px-3 py-2 text-right text-ink-2">{count(l.before)}</td>
                      <td className={`border-b border-line-soft px-3 py-2 text-right font-semibold ${l.delta > 0 ? 'text-ok' : l.delta < 0 ? 'text-out' : 'text-ink-3'}`}>
                        {signed(l.delta)}
                      </td>
                      <td className="border-b border-line-soft px-3 py-2 text-right font-semibold text-ink">{count(l.after)}</td>
                      {showReason && <td className="border-b border-line-soft px-3 py-2 text-ink-2">{l.reason || <span className="text-ink-3">–</span>}</td>}
                    </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
