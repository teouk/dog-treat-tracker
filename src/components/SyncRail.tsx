'use client';
import { IconAlert, IconLayers, IconLink, IconRefresh, Spinner } from '@/components/Icons';
import { formatWhen } from '@/lib/format';

export type ChannelSync = {
  key: 'amazon' | 'shopify' | 'ebay' | 'sheet';
  name: string;
  /** Muted text beside the name, e.g. which spreadsheet the sheet sync targets. */
  subtitle?: string | null;
  connected: boolean;
  installHref?: string;
  lastSync: Date | null;
  busy: boolean;
  /** Something else is running that this sync must wait for. */
  blocked?: boolean;
  /** Days without an update, once that means the scheduled sync is failing. */
  staleDays?: number | null;
  /** A problem to show in place of the last-synced time; `detail` is the tooltip. */
  issue?: { tone: 'error' | 'warn'; text: string; detail?: string } | null;
  onSync: () => void;
  syncTitle: string;
  secondary?: {
    label: string;
    title: string;
    busy: boolean;
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  };
  /** A secondary link in the same slot as `secondary`, e.g. "Open" the sheet. */
  link?: { label: string; href: string; title: string };
};

const btn =
  'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] font-semibold transition-colors ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

/**
 * The channel board: one segment per sales channel, each pairing its sync
 * action with when it last ran, plus the Google Sheet the stock is mirrored
 * to. These are the only controls on the page that talk to Amazon, Shopify,
 * eBay or Google — filters live in the bar below.
 */
export default function SyncRail({ channels, now }: { channels: ChannelSync[]; now: number }) {
  // Grid lines come from the 1px gap over the line colour, so they stay right
  // whether the segments sit in one row, two, or a stack.
  const cols = channels.length >= 4 ? 'sm:grid-cols-2 xl:grid-cols-4' : 'sm:grid-cols-3';
  return (
    <div
      role="group"
      aria-label="Channel syncs"
      className={`grid gap-px overflow-hidden rounded-lg border border-line bg-line-soft ${cols}`}
    >
      {channels.map(c => {
        const stale = c.staleDays != null;
        const issue = !c.busy && c.connected ? c.issue ?? null : null;
        const dot = c.busy
          ? <Spinner size={10} className="text-kraft" />
          : !c.connected
            ? <span className="h-2 w-2 rounded-full border border-ink-3" />
            : issue
              ? <span className={`h-2 w-2 rounded-full ${issue.tone === 'error' ? 'bg-out' : 'bg-low'}`} />
              : stale
                ? <span className="h-2 w-2 rounded-full bg-out" />
                : c.lastSync
                  ? <span className="h-2 w-2 rounded-full bg-ok" />
                  : <span className="h-2 w-2 rounded-full bg-ink-3" />;

        const statusText = c.busy
          ? 'Syncing…'
          : !c.connected
            ? 'Not connected'
            : issue
              ? issue.text
              : stale
                ? `No update for ${c.staleDays} days`
                : c.lastSync
                  ? `Synced ${formatWhen(c.lastSync, new Date(now))}`
                  : 'Never synced';

        const statusTone = issue
          ? issue.tone === 'error' ? 'font-medium text-out' : 'font-medium text-low'
          : stale && !c.busy ? 'font-medium text-out' : 'text-ink-2';

        return (
          <div key={c.key} className="min-w-0 bg-surface px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 truncate text-sm font-semibold text-ink">
                {c.name}
                {c.subtitle && (
                  <span className="ml-1.5 text-xs font-medium text-ink-3" title={c.subtitle}>{c.subtitle}</span>
                )}
              </p>
              {c.connected ? (
                <button
                  onClick={c.onSync}
                  disabled={c.busy || c.blocked}
                  title={c.syncTitle}
                  aria-label={`Sync ${c.name}`}
                  className={`${btn} shrink-0 border-line bg-raised text-ink hover:border-kraft`}
                >
                  {c.busy ? <Spinner size={13} /> : <IconRefresh size={15} />}
                  Sync
                </button>
              ) : (
                <a href={c.installHref} className={`${btn} shrink-0 border-line text-ink hover:border-kraft`}>
                  Connect
                </a>
              )}
            </div>
            <div className="mt-1 flex items-center justify-between gap-3">
              <p
                className={`flex min-w-0 items-center gap-1.5 text-[13px] ${statusTone}`}
                title={issue?.detail}
              >
                <span aria-hidden className="grid w-2.5 shrink-0 place-items-center">{dot}</span>
                <span className="truncate">{statusText}</span>
              </p>
              {c.secondary && c.connected && (
                <button
                  onClick={c.secondary.onClick}
                  disabled={c.busy || c.secondary.busy || c.blocked}
                  title={c.secondary.title}
                  className="inline-flex shrink-0 items-center gap-1 text-[13px] font-semibold text-ink-2 underline-offset-2 transition-colors hover:text-kraft hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {c.secondary.busy ? <Spinner size={12} /> : <IconLayers size={13} />}
                  {c.secondary.label}
                </button>
              )}
              {!c.secondary && c.link && c.connected && (
                <a
                  href={c.link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={c.link.title}
                  className="inline-flex shrink-0 items-center gap-1 text-[13px] font-semibold text-ink-2 underline-offset-2 transition-colors hover:text-kraft hover:underline"
                >
                  <IconLink size={13} />
                  {c.link.label}
                </a>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Shown under the rail when the nightly Amazon job has quietly stopped. */
export function StaleWarning({ days }: { days: number }) {
  return (
    <p
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-[color-mix(in_oklab,var(--out)_40%,var(--line))] bg-[color-mix(in_oklab,var(--out)_9%,var(--surface))] px-4 py-2.5 text-sm text-ink"
    >
      <IconAlert size={16} className="mt-0.5 shrink-0 text-out" />
      <span>
        Amazon stock hasn’t updated in {days} days, so the nightly sync is failing. Press
        Sync on Amazon FBA to see why.
      </span>
    </p>
  );
}
