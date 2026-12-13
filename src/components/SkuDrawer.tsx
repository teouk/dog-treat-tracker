'use client';
import { useEffect, useRef, useState } from 'react';
import { IconCheck, IconX, Spinner } from '@/components/Icons';
import BoxBadge from '@/components/BoxBadge';
import { type InventoryItem, LOW_STOCK_THRESHOLD, stockValue, thresholdOf, totalStock } from '@/lib/inventory-view';
import { actorName, count, formatExact, formatWhen, gbp, signed } from '@/lib/format';
import { displayName } from '@/lib/product-name';
import {
  parseBoxNo, parseThreshold, parseUnitCost,
  type SkuDetail, type SkuEvent, type SkuMeta,
} from '@/lib/sku-meta';

type Props = {
  item: InventoryItem;
  /** The row's status pill, so the drawer and the table read the same. */
  status: React.ReactNode;
  onClose: () => void;
  onMetaSaved: (sku: string, meta: SkuMeta) => void;
};

const costText = (n: number | null) => (n === null ? '' : n.toFixed(2));
const ZERO = 'text-ink-3 opacity-50';

/**
 * One SKU in full: what it is, where its stock sits, its shelf settings and
 * what last happened to it. A slide-over on the native <dialog>, so focus,
 * Escape and the inert page behind come from the browser.
 *
 * The figures are the table's own (passed in), so a DEPO save or a sync
 * while it is open shows here too, and the activity list refetches with it.
 */
export default function SkuDrawer({ item, status, onClose, onMetaSaved }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [detail, setDetail] = useState<SkuDetail | null>(null);
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    const el = ref.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (el && !el.open) el.showModal();
    return () => {
      if (el?.open) el.close();
      // Back to the SKU that opened it, so keyboard work carries on from there.
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/inventory/${encodeURIComponent(item.sku)}`)
      .then(async res => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'The activity did not load');
        return data as SkuDetail;
      })
      .then(d => { if (!cancelled) { setDetail(d); setLoadError(''); } })
      .catch(e => { if (!cancelled) setLoadError(e instanceof Error ? e.message : 'The activity did not load'); });
    return () => { cancelled = true; };
  }, [item.sku, item.shop_stock, item.fba_quantity, item.shopify_quantity, item.ebay_quantity]);

  const name = displayName(item.group_name);
  const total = totalStock(item);
  const value = item.unit_cost !== null ? stockValue(item) : null;
  const threshold = thresholdOf(item);

  return (
    <dialog
      ref={ref}
      aria-labelledby="sku-drawer-title"
      onCancel={e => { e.preventDefault(); onClose(); }}
      // The panel fills the dialog, so a click on the dialog itself is the backdrop.
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
      className="drawer-in m-0 ml-auto h-dvh max-h-none w-full max-w-[460px] overflow-hidden border-l border-line bg-surface p-0 shadow-lift"
    >
      <div className="flex h-full flex-col">
        <header className="border-b border-line-soft px-5 pb-4 pt-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2 id="sku-drawer-title" className="type-wide text-lg font-semibold leading-snug text-ink" title={name !== item.group_name ? item.group_name : undefined}>
                {name}
              </h2>
              {item.variant_label && <p className="mt-0.5 text-sm text-ink-2">{item.variant_label}</p>}
            </div>
            <button
              onClick={onClose}
              className="-mr-1.5 grid h-8 w-8 shrink-0 place-items-center rounded-md text-ink-2 transition-colors hover:bg-raised hover:text-ink"
              aria-label="Close details"
            >
              <IconX size={18} />
            </button>
          </div>
          <dl className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            <Ident label="SKU" value={item.sku} />
            <Ident label="FNSKU" value={detail?.fnsku} />
            <Ident label="ASIN" value={detail?.asin} />
            <BoxBadge box={item.box_no} />
          </dl>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto">
          <section aria-label="Stock" className="border-b border-line-soft px-5 py-4">
            <div className="flex items-end justify-between gap-4">
              <div>
                <p className="type-wide text-4xl font-semibold leading-none text-ink">{count(total)}</p>
                <p className="mt-1.5 text-xs text-ink-3">units owned · FBA + DEPO</p>
              </div>
              <div className="pb-0.5">{status}</div>
            </div>
            <dl className="mt-4 grid grid-cols-3 divide-x divide-line-soft rounded-md border border-line-soft">
              <Figure label="DEPO" value={count(item.shop_stock || 0)} depo />
              <Figure label="FBA" value={count(item.fba_quantity || 0)} />
              <Figure
                label="Alert at"
                value={count(threshold)}
                note={item.low_stock_threshold === null ? 'default' : undefined}
              />
            </dl>
            <p className="mt-3 text-sm text-ink-2">
              {value ? (
                <>
                  <span className="font-semibold text-ink">{gbp(value.depo + value.fba, true)}</span> at cost
                  <span className="text-ink-3"> · DEPO {gbp(value.depo, true)} · FBA {gbp(value.fba, true)}</span>
                </>
              ) : (
                <span className="text-ink-3">No unit cost yet, so no stock value.</span>
              )}
            </p>
            {(item.on_shopify || item.on_ebay) && (
              <p className="mt-1 text-xs text-ink-3">
                Listed
                {item.on_shopify && <> · Shopify {count(item.shopify_quantity || 0)}</>}
                {item.on_ebay && <> · eBay {count(item.ebay_quantity || 0)}</>}
              </p>
            )}
          </section>

          <section aria-labelledby="sku-fba-title" className="border-b border-line-soft px-5 py-4">
            <h3 id="sku-fba-title" className="text-[13px] font-semibold text-ink">At Amazon</h3>
            <dl className="mt-2.5 grid grid-cols-4 gap-px overflow-hidden rounded-md border border-line-soft bg-line-soft">
              <Breakdown label="Fulfillable" value={item.fba_fulfillable} />
              <Breakdown label="Inbound" value={item.fba_inbound} inbound />
              <Breakdown label="Reserved" value={item.fba_reserved} />
              <Breakdown label="Unfulfillable" value={item.fba_unfulfillable} />
            </dl>
            <p className="mt-2 text-xs text-ink-3">
              The FBA figure ({count(item.fba_quantity || 0)}) is Amazon&rsquo;s total and already includes inbound units.
            </p>
          </section>

          <SettingsForm item={item} onSaved={onMetaSaved} />

          <section aria-labelledby="sku-activity-title" className="px-5 py-4">
            <h3 id="sku-activity-title" className="text-[13px] font-semibold text-ink">Recent activity</h3>
            {loadError ? (
              <p role="alert" className="mt-3 text-sm text-out">{loadError}</p>
            ) : !detail ? (
              <p className="mt-3 inline-flex items-center gap-2 text-sm text-ink-2"><Spinner /> Loading…</p>
            ) : detail.events.length === 0 ? (
              <p className="mt-3 text-sm text-ink-3">Nothing recorded for this SKU yet.</p>
            ) : (
              <ol className="mt-1 divide-y divide-line-soft">
                {detail.events.map(e => <EventRow key={e.id} e={e} />)}
              </ol>
            )}
            {detail && detail.events.length >= 15 && (
              <p className="mt-2 text-xs text-ink-3">The last 15. History has everything.</p>
            )}
          </section>
        </div>
      </div>
    </dialog>
  );
}

function Ident({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="flex items-baseline gap-1.5">
      <dt className="text-ink-3">{label}</dt>
      <dd className={`code font-semibold ${value ? 'text-ink' : 'text-ink-3'}`}>{value || '—'}</dd>
    </div>
  );
}

function Figure({ label, value, note, depo }: { label: string; value: string; note?: string; depo?: boolean }) {
  return (
    <div className={`px-3 py-2 ${depo ? 'depo-band' : ''}`}>
      <dt className={`text-[11px] font-semibold ${depo ? 'text-kraft' : 'text-ink-3'}`}>{label}</dt>
      <dd className="text-base font-semibold text-ink">
        {value}
        {note && <span className="ml-1.5 text-[11px] font-medium text-ink-3">{note}</span>}
      </dd>
    </div>
  );
}

function Breakdown({ label, value, inbound }: { label: string; value: number; inbound?: boolean }) {
  return (
    <div className="min-w-0 bg-surface px-2 py-2">
      <dt className="truncate text-[11px] font-semibold text-ink-3" title={label}>{label}</dt>
      <dd className={`text-base font-semibold ${!value ? ZERO : inbound ? 'text-transfer' : 'text-ink'}`}>{count(value || 0)}</dd>
    </div>
  );
}

const DOT: Record<SkuEvent['kind'], string> = {
  manual: 'bg-kraft',
  undo: 'bg-kraft',
  delivery: 'bg-ok',
  transfer: 'bg-transfer',
  sync: 'bg-ink-3',
};

function EventRow({ e }: { e: SkuEvent }) {
  const at = new Date(e.at);
  return (
    <li className="flex gap-3 py-2.5">
      <span aria-hidden className={`mt-[7px] h-2 w-2 shrink-0 rounded-full ${e.ok ? DOT[e.kind] : 'bg-out'}`} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="truncate text-sm font-medium text-ink">
            {e.label}
            {!e.ok && <span className="ml-1.5 text-xs font-semibold text-out">failed</span>}
          </p>
          {e.ok && (
            <p className="shrink-0 text-sm">
              <span className="text-ink-3">{count(e.before)} → </span>
              <span className="font-semibold text-ink">{count(e.after)}</span>
            </p>
          )}
        </div>
        <div className="mt-0.5 flex items-baseline justify-between gap-3 text-xs text-ink-3">
          <p className="truncate">
            <span className={e.location === 'DEPO' ? 'font-semibold text-kraft' : 'font-semibold text-ink-2'}>{e.location}</span>
            {' · '}{actorName(e.by)}{' · '}
            <time dateTime={e.at} title={formatExact(at)}>{formatWhen(at)}</time>
          </p>
          {e.ok && e.delta !== 0 && (
            <span className={`shrink-0 font-semibold ${e.delta > 0 ? 'text-ok' : 'text-out'}`}>{signed(e.delta)}</span>
          )}
        </div>
      </div>
    </li>
  );
}

/**
 * Box No, unit cost and alert level. Saved together in one request that
 * touches nothing else: no stock change, no History entry, no Sheet write.
 */
function SettingsForm({ item, onSaved }: { item: InventoryItem; onSaved: (sku: string, meta: SkuMeta) => void }) {
  const [box, setBox] = useState(item.box_no ?? '');
  const [cost, setCost] = useState(costText(item.unit_cost));
  const [alert, setAlert] = useState(item.low_stock_threshold === null ? '' : String(item.low_stock_threshold));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  const pBox = parseBoxNo(box);
  const pCost = parseUnitCost(cost);
  const pAlert = parseThreshold(alert);
  const invalid = !pBox.ok || !pCost.ok || !pAlert.ok;

  const changes: Partial<SkuMeta> = {};
  if (pBox.ok && pBox.value !== item.box_no) changes.box_no = pBox.value;
  if (pCost.ok && pCost.value !== item.unit_cost) changes.unit_cost = pCost.value;
  if (pAlert.ok && pAlert.value !== item.low_stock_threshold) changes.low_stock_threshold = pAlert.value;
  const dirty = Object.keys(changes).length > 0;

  function edit(set: (v: string) => void) {
    return (e: React.ChangeEvent<HTMLInputElement>) => {
      set(e.target.value);
      setSaved(false);
      setError('');
    };
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!dirty || invalid || saving) return;
    setSaving(true);
    setError('');
    try {
      const res = await fetch(`/api/inventory/${encodeURIComponent(item.sku)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(changes),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'The settings did not save');
      const meta: SkuMeta = {
        box_no: data.box_no ?? null,
        unit_cost: data.unit_cost ?? null,
        low_stock_threshold: data.low_stock_threshold ?? null,
      };
      // Show what was stored: "#y33" comes back as "Y33", "4.5" as "4.50".
      setBox(meta.box_no ?? '');
      setCost(costText(meta.unit_cost));
      setAlert(meta.low_stock_threshold === null ? '' : String(meta.low_stock_threshold));
      onSaved(item.sku, meta);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The settings did not save');
    } finally {
      setSaving(false);
    }
  }

  const field = 'h-9 w-full rounded-md border bg-raised px-2.5 text-sm text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-kraft focus:shadow-[0_0_0_1px_var(--kraft)]';
  const tone = (ok: boolean) => (ok ? 'border-line' : 'border-out');
  const fieldError = (!pBox.ok && pBox.error) || (!pCost.ok && pCost.error) || (!pAlert.ok && pAlert.error) || '';

  return (
    <form onSubmit={save} aria-labelledby="sku-settings-title" className="border-b border-line-soft px-5 py-4">
      <h3 id="sku-settings-title" className="text-[13px] font-semibold text-ink">Settings</h3>
      <div className="mt-2.5 grid grid-cols-3 gap-2.5">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink-2">Box No</span>
          <span className="relative block">
            <span aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 font-mono text-sm text-ink-3">#</span>
            <input
              value={box}
              onChange={edit(setBox)}
              placeholder="Y33"
              autoComplete="off"
              spellCheck={false}
              maxLength={20}
              aria-invalid={!pBox.ok || undefined}
              className={`${field} ${tone(pBox.ok)} pl-6 font-mono uppercase`}
            />
          </span>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink-2">Unit cost</span>
          <span className="relative block">
            <span aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-ink-3">£</span>
            <input
              value={cost}
              onChange={edit(setCost)}
              inputMode="decimal"
              placeholder="0.00"
              autoComplete="off"
              aria-invalid={!pCost.ok || undefined}
              aria-describedby="sku-cost-hint"
              className={`${field} ${tone(pCost.ok)} pl-6`}
            />
          </span>
          <span id="sku-cost-hint" className="mt-1 block text-[11px] text-ink-3">per pack</span>
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-ink-2">Low stock alert</span>
          <input
            value={alert}
            onChange={edit(setAlert)}
            inputMode="numeric"
            placeholder={String(LOW_STOCK_THRESHOLD)}
            autoComplete="off"
            aria-invalid={!pAlert.ok || undefined}
            aria-describedby="sku-alert-hint"
            className={`${field} ${tone(pAlert.ok)}`}
          />
          <span id="sku-alert-hint" className="mt-1 block text-[11px] text-ink-3">
            {alert.trim() ? 'units or fewer' : `default ${LOW_STOCK_THRESHOLD}`}
          </span>
        </label>
      </div>

      <div className="mt-3 flex min-h-9 items-center justify-end gap-3">
        <p role={error || fieldError ? 'alert' : 'status'} className={`mr-auto text-xs ${error || fieldError ? 'font-medium text-out' : 'text-ok'}`}>
          {error || fieldError || (saved && !dirty ? (
            <span className="inline-flex items-center gap-1 font-semibold"><IconCheck size={13} /> Saved</span>
          ) : null)}
        </p>
        <button
          type="submit"
          disabled={!dirty || invalid || saving}
          className="inline-flex h-9 items-center gap-2 rounded-md bg-kraft px-3.5 text-sm font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong disabled:cursor-not-allowed disabled:opacity-45"
        >
          {saving && <Spinner />}
          Save settings
        </button>
      </div>
    </form>
  );
}
