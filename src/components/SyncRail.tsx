'use client';
import { IconAlert, IconLayers, IconRefresh, Spinner } from '@/components/Icons';
import { formatWhen } from '@/lib/format';

export type ChannelSync = {
  key: 'amazon' | 'shopify' | 'ebay';
  name: string;
  connected: boolean;
  installHref?: string;
  lastSync: Date | null;
  busy: boolean;
  /** Something else is running that this sync must wait for. */
  blocked?: boolean;
  /** Days without an update, once that means the scheduled sync is failing. */
  staleDays?: number | null;
  onSync: () => void;
  syncTitle: string;
  secondary?: {
    label: string;
    title: string;
    busy: boolean;
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  };
};

const btn =
  'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] font-semibold transition-colors ' +
  'disabled:cursor-not-allowed disabled:opacity-50';

/**
 * The channel board: one segment per sales channel, each pairing its sync
 * action with when it last ran. These are the only controls on the page that
 * talk to Amazon, Shopify or eBay — filters live in the bar below.
 */
export default function SyncRail({ channels, now }: { channels: ChannelSync[]; now: number }) {
  return (
    <div
      role="group"
      aria-label="Channel syncs"
      className="grid divide-y divide-line-soft overflow-hidden rounded-lg border border-line bg-surface sm:grid-cols-3 sm:divide-x sm:divide-y-0"
    >
      {channels.map(c => {
        const stale = c.staleDays != null;
        const dot = c.busy
          ? <Spinner size={10} className="text-kraft" />
          : !c.connected
            ? <span className="h-2 w-2 rounded-full border border-ink-3" />
            : stale
              ? <span className="h-2 w-2 rounded-full bg-out" />
              : c.lastSync
                ? <span className="h-2 w-2 rounded-full bg-ok" />
                : <span className="h-2 w-2 rounded-full bg-ink-3" />;

        const statusText = c.busy
          ? 'Syncing…'
          : !c.connected
            ? 'Not connected'
            : stale
              ? `No update for ${c.staleDays} days`
              : c.lastSync
                ? `Synced ${formatWhen(c.lastSync, new Date(now))}`
                : 'Never synced';

        return (
          <div key={c.key} className="min-w-0 px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <p className="truncate text-sm font-semibold text-ink">{c.name}</p>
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
              <p className={`flex min-w-0 items-center gap-1.5 text-[13px] ${stale && !c.busy ? 'font-medium text-out' : 'text-ink-2'}`}>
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
