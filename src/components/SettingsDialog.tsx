'use client';
import { useState } from 'react';
import Dialog from '@/components/Dialog';
import { Spinner } from '@/components/Icons';
import { formatWhen } from '@/lib/format';

type Props = {
  open: boolean;
  onClose: () => void;
  deductAmazon: boolean;
  onDeductAmazon: (enabled: boolean) => Promise<void>;
  amazonLastSync: Date | null;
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

/**
 * Settings that change how stock is calculated, and the Amazon
 * connection. Kept behind a dialog so none of it sits under a long table
 * where it can be clicked by accident.
 */
export default function SettingsDialog({ open, onClose, deductAmazon, onDeductAmazon, amazonLastSync }: Props) {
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
      description="Stock rules and the Amazon connection. Changes apply straight away."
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
        <h3 id="connections-heading" className="px-5 pb-1 pt-4 text-sm font-semibold text-ink-2">Connection</h3>
        <div className="px-5 pb-5 pt-3">
          <p className="flex items-center gap-2 text-sm font-semibold text-ink">
            <span aria-hidden className="h-2 w-2 rounded-full bg-ok" />
            Amazon
          </p>
          <p className="mt-0.5 text-sm text-ink-2">
            Connected with the seller credentials stored on the server.
            {amazonLastSync && <> Last sync {formatWhen(amazonLastSync)}.</>}
          </p>
        </div>
      </section>
    </Dialog>
  );
}
