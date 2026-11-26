'use client';
import { useState } from 'react';
import Dialog from '@/components/Dialog';
import { IconAlert, Spinner } from '@/components/Icons';
import { formatWhen } from '@/lib/format';

type Connection = {
  key: 'amazon' | 'shopify' | 'ebay';
  name: string;
  connected: boolean;
  lastSync: Date | null;
  /** Absent for Amazon, whose credentials live on the server. */
  installHref?: string;
  onDisconnect?: () => Promise<void>;
};

type Props = {
  open: boolean;
  onClose: () => void;
  deductAmazon: boolean;
  onDeductAmazon: (enabled: boolean) => Promise<void>;
  connections: Connection[];
};

function Switch({ checked, onChange, disabled, labelledBy, describedBy }: {
  checked: boolean; onChange: (next: boolean) => void; disabled?: boolean;
  labelledBy: string; describedBy: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${
        checked ? 'border-kraft bg-kraft' : 'border-line bg-sunken'
      }`}
    >
      <span
        className={`inline-block h-4.5 w-4.5 rounded-full shadow transition-transform ${
          checked ? 'translate-x-[22px] bg-kraft-ink' : 'translate-x-[3px] bg-ink-3'
        }`}
      />
    </button>
  );
}

function ConnectionRow({ c }: { c: Connection }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  async function disconnect() {
    if (!c.onDisconnect) return;
    setBusy(true);
    try {
      await c.onDisconnect();
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <span
              aria-hidden
              className={`h-2 w-2 rounded-full ${c.connected ? 'bg-ok' : 'border border-ink-3'}`}
            />
            {c.name}
          </p>
          <p className="mt-0.5 text-sm text-ink-2">
            {c.key === 'amazon'
              ? 'Connected with the seller credentials stored on the server.'
              : c.connected ? 'Connected.' : 'Not connected.'}
            {c.connected && c.lastSync && <> Last sync {formatWhen(c.lastSync)}.</>}
          </p>
        </div>

        {c.key !== 'amazon' && (c.connected ? (
          !confirming && (
            <button
              onClick={() => setConfirming(true)}
              className="rounded-md border border-line px-3 py-1.5 text-sm font-semibold text-ink-2 transition-colors hover:border-out hover:text-out"
            >
              Disconnect…
            </button>
          )
        ) : (
          <a
            href={c.installHref}
            className="rounded-md border border-line bg-raised px-3 py-1.5 text-sm font-semibold text-ink transition-colors hover:border-kraft"
          >
            Connect {c.name}
          </a>
        ))}
      </div>

      {confirming && (
        <div
          role="alertdialog"
          aria-label={`Disconnect ${c.name}`}
          className="mt-3 rounded-lg border border-[color-mix(in_oklab,var(--out)_45%,var(--line))] bg-[color-mix(in_oklab,var(--out)_8%,var(--surface))] p-3"
        >
          <p className="flex gap-2 text-sm text-ink">
            <IconAlert size={16} className="mt-0.5 shrink-0 text-out" />
            <span>
              {c.name} stock will stop updating until you authorise it again. Stock figures
              already in the table stay as they are.
            </span>
          </p>
          <div className="mt-3 flex justify-end gap-2">
            <button
              onClick={() => setConfirming(false)}
              disabled={busy}
              className="rounded-md px-3 py-1.5 text-sm font-semibold text-ink-2 hover:bg-raised hover:text-ink"
            >
              Keep connected
            </button>
            <button
              onClick={disconnect}
              disabled={busy}
              className="inline-flex items-center gap-2 rounded-md bg-out px-3 py-1.5 text-sm font-semibold text-canvas transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              {busy && <Spinner size={13} />}
              Disconnect {c.name}
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * Settings that change how stock is calculated, and the channel
 * connections. Kept behind a dialog so none of it sits under a long table
 * where it can be clicked by accident.
 */
export default function SettingsDialog({ open, onClose, deductAmazon, onDeductAmazon, connections }: Props) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function toggleDeduct(next: boolean) {
    setSaving(true);
    setError('');
    try {
      await onDeductAmazon(next);
    } catch {
      setError('That setting didn’t save. Check your connection and try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Settings"
      description="Stock rules and channel connections. Changes apply straight away."
      width="md"
    >
      <section aria-labelledby="rules-heading">
        <h3 id="rules-heading" className="px-5 pb-1 pt-4 text-sm font-semibold text-ink-2">Stock rules</h3>
        <div className="flex items-start justify-between gap-4 px-5 py-3">
          <div className="min-w-0">
            <p id="deduct-label" className="text-sm font-semibold text-ink">
              Deduct DEPO stock when stock is sent to Amazon
            </p>
            <p id="deduct-desc" className="mt-1 text-sm text-ink-2">
              When a full Amazon refresh finds a new FBA inbound shipment, its units come off
              DEPO so they aren’t counted in both places. Each shipment is only deducted once.
            </p>
            {error && <p role="alert" className="mt-2 text-sm font-medium text-out">{error}</p>}
          </div>
          <div className="flex items-center gap-2 pt-0.5">
            {saving && <Spinner size={13} className="text-ink-3" />}
            <Switch
              checked={deductAmazon}
              onChange={toggleDeduct}
              disabled={saving}
              labelledBy="deduct-label"
              describedBy="deduct-desc"
            />
          </div>
        </div>
      </section>

      <section aria-labelledby="connections-heading" className="mt-2 border-t border-line-soft">
        <h3 id="connections-heading" className="px-5 pb-1 pt-4 text-sm font-semibold text-ink-2">Connections</h3>
        <ul className="divide-y divide-line-soft pb-2">
          {connections.map(c => <ConnectionRow key={c.key} c={c} />)}
        </ul>
      </section>
    </Dialog>
  );
}
