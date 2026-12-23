'use client';
import { Fragment, useId } from 'react';
import Menu, { type MenuItem } from '@/components/Menu';
import { IconAlert, IconChevronDown, IconClipboardCheck, IconExternal, IconPallet, IconReceipt, IconRefresh, Spinner } from '@/components/Icons';
import { formatExact, formatShort } from '@/lib/format';

export type ChannelPill = {
  key: 'amazon' | 'sheet';
  /** Pill label: "FBA", "Sheet". */
  name: string;
  /** Tooltip heading: "Amazon FBA stock", "Google Sheet". */
  fullName: string;
  connected: boolean;
  installHref?: string;
  lastSync: Date | null;
  /** The figures are still on their way, so there is no last sync to show yet. */
  loading?: boolean;
  busy: boolean;
  /** Waiting for its turn in a Sync all run. */
  queued?: boolean;
  /** Replaces the time: a failed sync, a stalled nightly job, edits waiting. */
  issue?: { tone: 'error' | 'warn'; short: string; detail: string } | null;
  /** Never truncated, e.g. "STAGING" for the staging spreadsheet. */
  badge?: string | null;
  /** Extra tooltip lines. */
  notes?: string[];
  link?: { href: string; label: string };
};

export type SyncAllState = {
  onClick: () => void;
  disabled: boolean;
  running: { label: string; step: number; total: number } | null;
  title: string;
};

const TONE_TEXT = {
  ok: 'text-ink-2',
  stale: 'text-[color-mix(in_oklab,var(--low)_75%,var(--ink-3))]',
  warn: 'font-medium text-low',
  error: 'font-medium text-out',
} as const;

/**
 * A sync older than this is stale. The nightly job runs every 24 hours, so a
 * figure that survives past 26 hours means a run was missed — still worth a
 * look, though not the red of a failure.
 */
export const STALE_AFTER_MS = 26 * 3_600_000;

function Pill({ c, now }: { c: ChannelPill; now: number }) {
  const tipId = useId();

  if (!c.connected) {
    return (
      <a
        href={c.installHref}
        title={`${c.fullName} is not connected. Connect it to sync its stock.`}
        className="inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors hover:bg-raised"
      >
        <span aria-hidden className="h-2 w-2 rounded-full border border-ink-3" />
        <span className="font-semibold text-ink-2">{c.name}</span>
        <span className="font-semibold text-kraft">Connect</span>
      </a>
    );
  }

  const stale = !c.busy && !c.queued && !c.issue && !!c.lastSync && now - c.lastSync.getTime() > STALE_AFTER_MS;
  const tone = c.busy || c.queued ? 'ok' : c.issue?.tone ?? (stale ? 'stale' : 'ok');
  const dot = c.busy
    ? <Spinner size={10} className="text-kraft" />
    : c.queued
      ? <span className="h-2 w-2 rounded-full border border-kraft" />
      : c.issue
        ? <span className={`h-2 w-2 rounded-full ${c.issue.tone === 'error' ? 'bg-out' : 'bg-low'}`} />
        : stale
          ? <span className="h-2 w-2 rounded-full bg-low opacity-70" />
          : c.lastSync
            ? <span className="h-2 w-2 rounded-full bg-ok" />
            : <span className="h-2 w-2 rounded-full bg-low" />;

  const text = c.busy
    ? 'Syncing…'
    : c.queued
      ? 'Next'
      : c.issue
        ? c.issue.short
        : c.lastSync
          ? formatShort(c.lastSync, new Date(now))
          : c.loading ? '…' : 'Never';

  return (
    // Positioned from `sm` up only: on a phone the tooltip spans the whole bar.
    <div className="group/pill flex items-center sm:relative">
      <span
        tabIndex={0}
        aria-describedby={tipId}
        className="inline-flex h-8 cursor-default items-center gap-1.5 rounded-md px-2 text-[13px] outline-none transition-colors hover:bg-raised focus-visible:bg-raised focus-visible:shadow-[inset_0_0_0_1px_var(--kraft)]"
      >
        <span aria-hidden className="grid w-2.5 shrink-0 place-items-center">{dot}</span>
        <span className="font-semibold text-ink">{c.name}</span>
        {c.badge && (
          <span className="shrink-0 rounded bg-[color-mix(in_oklab,var(--low)_18%,transparent)] px-1 py-px text-[10px] font-bold leading-4 tracking-wide text-low">
            {c.badge}
          </span>
        )}
        <span className={`whitespace-nowrap ${TONE_TEXT[tone]}`}>{text}</span>
      </span>

      {c.link && (
        <a
          href={c.link.href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={c.link.label}
          title={c.link.label}
          className="-ml-1 grid h-7 w-7 shrink-0 place-items-center rounded text-ink-3 transition-colors hover:bg-raised hover:text-kraft"
        >
          <IconExternal size={14} />
        </a>
      )}

      <div
        id={tipId}
        role="tooltip"
        className="pointer-events-none absolute inset-x-0 top-full z-40 mt-1.5 hidden space-y-1 rounded-lg border border-line bg-raised p-3 text-xs leading-relaxed text-ink-2 shadow-lift group-hover/pill:block group-focus-within/pill:block sm:inset-x-auto sm:left-0 sm:w-80"
      >
        <p className="text-sm font-semibold text-ink">{c.fullName}</p>
        <p>
          {c.busy
            ? 'Syncing now…'
            : c.queued
              ? 'Waiting its turn in Sync all.'
              : stale
                ? <span className="font-medium text-low">Stale — last synced {formatExact(c.lastSync!)}</span>
                : c.lastSync
                  ? <>Last synced {formatExact(c.lastSync)}</>
                  : 'Never synced.'}
        </p>
        {c.issue && (
          <p className={c.issue.tone === 'error' ? 'font-medium text-out' : 'font-medium text-low'}>{c.issue.detail}</p>
        )}
        {c.notes?.map(n => <p key={n}>{n}</p>)}
      </div>
    </div>
  );
}

/**
 * The operations bar: where each channel stands, one action that brings them
 * all up to date, the individual syncs behind its menu, and Receive delivery.
 * Filters live in the bar below; nothing here changes what the table shows.
 */
export default function OpsBar({ channels, now, syncAll, menuItems, onReceive, onSales, countMode }: {
  channels: ChannelPill[];
  now: number;
  syncAll: SyncAllState;
  menuItems: MenuItem[];
  onReceive: () => void;
  onSales: () => void;
  countMode: { on: boolean; onToggle: () => void };
}) {
  const r = syncAll.running;
  const quiet =
    'border border-line bg-surface text-[13px] font-semibold text-ink transition-colors hover:border-kraft disabled:cursor-not-allowed disabled:opacity-60';

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <div
        role="group"
        aria-label="Channel sync status"
        className="relative flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-y-0.5 rounded-lg border border-line bg-surface px-1 py-1"
      >
        {channels.map((c, i) => (
          <Fragment key={c.key}>
            {i > 0 && <span aria-hidden className="mx-0.5 hidden h-4 w-px bg-line-soft sm:block" />}
            <Pill c={c} now={now} />
          </Fragment>
        ))}
      </div>

      <div className="flex gap-2">
        {/* On phones the menu hangs from the whole split button, so it stays on screen. */}
        <div className="relative flex flex-1 sm:flex-none">
          <button
            onClick={syncAll.onClick}
            disabled={syncAll.disabled}
            title={syncAll.title}
            aria-label={r ? `Syncing ${r.label}, step ${r.step} of ${r.total}` : undefined}
            className={`${quiet} inline-flex h-11 min-w-0 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-l-lg px-3 sm:min-w-[8.5rem] sm:flex-none sm:px-3.5`}
          >
            {/* The icon gives way on a phone, where the Count toggle shares the row. */}
            {r ? <Spinner size={14} className="text-kraft" /> : <IconRefresh size={16} className="hidden sm:block" />}
            {r ? (
              <span className="whitespace-nowrap">
                {r.label} <span className="font-medium text-ink-3">{r.step}/{r.total}</span>
              </span>
            ) : 'Sync all'}
          </button>
          <Menu
            label="More sync actions"
            title="Sync one channel, run a full Amazon refresh, or open the sheet"
            items={menuItems}
            rootClassName="sm:relative"
            panelClassName="left-0 sm:left-auto sm:right-0"
            buttonClassName={`${quiet} grid h-11 w-10 place-items-center rounded-r-lg border-l-0 text-ink-2 aria-expanded:bg-raised`}
          >
            <IconChevronDown size={16} />
          </Menu>
        </div>

        <button
          onClick={countMode.onToggle}
          aria-pressed={countMode.on}
          aria-label={countMode.on ? 'Leave Count mode' : 'Count mode'}
          title={countMode.on ? 'Leave Count mode' : 'Count DEPO box by box, confirming each figure with Enter'}
          className={`${quiet} inline-flex h-11 w-11 shrink-0 items-center justify-center gap-2 rounded-lg xl:w-auto xl:px-3.5 ${
            countMode.on ? '!border-kraft bg-[color-mix(in_oklab,var(--kraft)_12%,var(--surface))]' : ''
          }`}
        >
          <IconClipboardCheck size={17} className={countMode.on ? 'text-kraft' : 'text-ink-2'} />
          {/* Icon only until there is room, so the status pills stay on one line. */}
          <span className="hidden xl:inline">Count</span>
        </button>

        <button
          onClick={onSales}
          aria-haspopup="dialog"
          aria-label="Shop sales"
          title="Take Shopify sales off DEPO"
          className={`${quiet} inline-flex h-11 w-11 shrink-0 items-center justify-center gap-2 rounded-lg lg:w-auto lg:px-3.5`}
        >
          <IconReceipt size={17} className="text-ink-2" />
          <span className="hidden lg:inline">Sales</span>
        </button>

        <button
          onClick={onReceive}
          aria-label="Receive delivery"
          className="inline-flex h-11 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-kraft px-3 text-sm font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong sm:flex-none sm:px-4"
        >
          <IconPallet size={18} className="hidden sm:block" />
          {/* Shortened on a phone, where four controls share the row. */}
          <span>Receive<span className="hidden sm:inline"> delivery</span></span>
        </button>
      </div>
    </div>
  );
}

/** Shown under the bar when the nightly Amazon job has quietly stopped. */
export function StaleWarning({ days }: { days: number }) {
  return (
    <p
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-[color-mix(in_oklab,var(--out)_40%,var(--line))] bg-[color-mix(in_oklab,var(--out)_9%,var(--surface))] px-4 py-2.5 text-sm text-ink"
    >
      <IconAlert size={16} className="mt-0.5 shrink-0 text-out" />
      <span>
        Amazon stock hasn’t updated in {days} days, so the nightly sync is failing. Press
        Sync all to see why.
      </span>
    </p>
  );
}
