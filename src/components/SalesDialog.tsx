'use client';
import { useEffect, useState } from 'react';
import Dialog from '@/components/Dialog';
import { IconAlert, IconUndo, Spinner } from '@/components/Icons';
import { displayName } from '@/lib/product-name';
import { actorName, count, formatWhen, plural } from '@/lib/format';
import type { SaleGroup, SalesResponse } from '@/lib/sales/plan';

type Row = { on: boolean; quantity: string };
type Props = {
  onClose: () => void;
  /** Called after DEPO changed, with a line to show. */
  onChanged: (message: string) => void;
};

const quantityOf = (g: SaleGroup, r: Row | undefined) => {
  if (r && !r.on) return 0;
  const raw = r ? r.quantity : String(g.sold);
  return /^\d{1,6}$/.test(raw) ? Number(raw) : null;
};

/**
 * What the shop sold and DEPO does not know about yet. Nothing comes off until
 * Confirm; a product made up from bulk is unticked, which clears its orders
 * from the list and leaves its DEPO figure alone.
 */
export default function SalesDialog({ onClose, onChanged }: Props) {
  const [data, setData] = useState<SalesResponse | null>(null);
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [dismiss, setDismiss] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<'confirm' | 'undo' | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await fetch('/api/sales').catch(() => null);
      const body = await res?.json().catch(() => null);
      if (cancelled) return;
      if (res?.ok && body) { setData(body as SalesResponse); setRows({}); setDismiss(new Set()); }
      else setError(body?.error || 'The orders did not load. Check the connection and try again.');
    })();
    return () => { cancelled = true; };
  }, [reload]);

  const groups = data?.groups ?? [];
  const unmatched = data?.unmatched ?? [];
  const invalid = groups.some(g => quantityOf(g, rows[g.sku]) === null);
  const units = groups.reduce((n, g) => n + (quantityOf(g, rows[g.sku]) ?? 0), 0);
  const orders = new Set(groups.flatMap(g => g.lines.map(l => l.order))).size;
  const nothing = groups.length === 0 && dismiss.size === 0;

  function edit(g: SaleGroup, change: Partial<Row>) {
    setRows(prev => ({ ...prev, [g.sku]: { ...(prev[g.sku] ?? { on: true, quantity: String(g.sold) }), ...change } }));
  }

  async function send(kind: 'confirm' | 'undo', url: string, payload: unknown) {
    setBusy(kind);
    setError('');
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }).catch(() => null);
    const body = await res?.json().catch(() => null);
    setBusy(null);
    if (res?.ok) return body as { units: number; short?: string[] };
    setError(body?.error || 'No answer from the server. Reopen Sales to see whether it went through.');
    if (res?.status === 409) { setData(null); setReload(n => n + 1); }
    return null;
  }

  async function confirm() {
    const done = await send('confirm', '/api/sales', {
      lineIds: groups.flatMap(g => g.lines.map(l => l.lineId)),
      dismiss: [...dismiss],
      deduct: groups.map(g => ({ sku: g.sku, quantity: quantityOf(g, rows[g.sku]) ?? 0 })),
    });
    if (!done) return;
    onChanged(
      `Sales confirmed — ${plural(done.units, 'unit')} off DEPO` +
      (done.short?.length ? `. ${plural(done.short.length, 'SKU')} had less than was sold and stopped at 0: ${done.short.join(', ')}` : ''),
    );
    onClose();
  }

  async function undo(id: string) {
    const done = await send('undo', '/api/sales/undo', { id });
    if (!done) return;
    onChanged(`Sales undone — ${plural(done.units, 'unit')} back in DEPO`);
    setData(null);
    setReload(n => n + 1);
  }

  return (
    <Dialog
      open
      onClose={onClose}
      locked={!!busy}
      title="Shop sales"
      description="Shopify orders not yet taken off DEPO. Untick anything made up from bulk."
      footer={data?.connected && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-ink-2" aria-live="polite">
            {nothing ? 'Nothing to confirm' : <><span className="font-semibold text-ink">{plural(units, 'unit')}</span> off DEPO · {plural(orders, 'order')}</>}
          </p>
          <button
            type="button"
            onClick={() => void confirm()}
            disabled={!!busy || nothing || invalid}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-kraft px-4 text-sm font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy === 'confirm' && <Spinner size={14} />}
            Confirm
          </button>
        </div>
      )}
    >
      {error && (
        <div role="alert" className="mx-5 mt-4 flex items-start justify-between gap-3 rounded-md border border-[color-mix(in_oklab,var(--out)_45%,var(--line))] bg-[color-mix(in_oklab,var(--out)_9%,var(--surface))] px-3 py-2 text-sm font-medium text-ink">
          <span>{error}</span>
          {!data && <button type="button" onClick={() => { setError(''); setReload(n => n + 1); }} className="shrink-0 font-semibold text-kraft">Try again</button>}
        </div>
      )}

      {!data && !error && (
        <p className="flex items-center justify-center gap-2 px-5 py-14 text-sm text-ink-2"><Spinner /> Reading Shopify orders…</p>
      )}

      {data && !data.connected && <p className="px-5 py-14 text-center text-sm text-ink-2">Shopify is not connected.</p>}

      {data?.connected && groups.length === 0 && unmatched.length === 0 && (
        <p className="px-5 py-14 text-center text-sm text-ink-2">
          All caught up. New orders since {formatWhen(new Date(data.since))} appear here.
        </p>
      )}

      {groups.length > 0 && (
        <ul className="divide-y divide-line-soft">
          {groups.map(g => {
            const r = rows[g.sku];
            const on = r?.on ?? true;
            const q = quantityOf(g, r);
            const name = displayName(g.name);
            return (
              <li key={g.sku} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
                <label className="flex min-w-0 flex-1 basis-60 cursor-pointer items-start gap-3">
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={e => edit(g, { on: e.target.checked })}
                    className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--kraft)]"
                  />
                  <span className={`min-w-0 ${on ? '' : 'opacity-55'}`}>
                    <span className="block text-sm font-semibold text-ink">
                      {name}{g.variant && <span className="font-medium text-ink-2"> · {g.variant}</span>}
                    </span>
                    <span className="mt-0.5 block text-xs text-ink-2">
                      <span className="code">{g.sku}</span> · {g.lines.map(l => (l.quantity > 1 ? `${l.order} ×${l.quantity}` : l.order)).join(', ')}
                    </span>
                    {on && g.editedAt && (
                      <span className="mt-1 flex items-start gap-1.5 text-xs font-medium text-low">
                        <IconAlert size={13} className="mt-0.5 shrink-0" />
                        DEPO was typed in {formatWhen(new Date(g.editedAt))}, after an order here. Untick if that count already left these out.
                      </span>
                    )}
                  </span>
                </label>
                <div className="ml-8 flex items-center gap-3 sm:ml-0">
                  <input
                    type="text"
                    inputMode="numeric"
                    disabled={!on}
                    value={on ? r?.quantity ?? String(g.sold) : '0'}
                    onChange={e => edit(g, { quantity: e.target.value.replace(/\D/g, '').slice(0, 6) })}
                    aria-label={`Units of ${name} ${g.variant ?? ''} to take off DEPO`}
                    aria-invalid={q === null}
                    className={`h-9 w-16 rounded-md border bg-raised px-2 text-right text-sm font-semibold text-ink outline-none focus:border-kraft disabled:opacity-50 ${q === null ? 'border-out' : 'border-line'}`}
                  />
                  <p className="w-36 text-right text-sm text-ink-2">
                    {q === null ? 'Enter a number'
                      : q === 0 ? <>DEPO stays {count(g.depo)}</>
                        : <>{count(g.depo)} → <span className={`font-semibold ${q > g.depo ? 'text-out' : 'text-ink'}`}>{count(Math.max(0, g.depo - q))}</span></>}
                    {q !== null && q > g.depo && <span className="block text-xs font-medium text-out">{count(q - g.depo)} more than DEPO has</span>}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {unmatched.length > 0 && (
        <section aria-labelledby="sales-unmatched" className="border-t border-line-soft bg-sunken/50 px-5 py-4">
          <h3 id="sales-unmatched" className="text-sm font-semibold text-ink">Not in the app</h3>
          <p className="mt-0.5 text-xs text-ink-2">These SKUs match nothing here, so nothing is deducted. Adjust DEPO by hand if needed, then tick to clear them.</p>
          <ul className="mt-2 space-y-2">
            {unmatched.map(l => (
              <li key={l.lineId}>
                <label className="flex cursor-pointer items-start gap-3 text-sm text-ink">
                  <input
                    type="checkbox"
                    checked={dismiss.has(l.lineId)}
                    onChange={e => setDismiss(prev => {
                      const next = new Set(prev);
                      if (e.target.checked) next.add(l.lineId); else next.delete(l.lineId);
                      return next;
                    })}
                    className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--kraft)]"
                  />
                  <span className="min-w-0">
                    {l.title} <span className="font-semibold">×{count(l.quantity)}</span>
                    <span className="block text-xs text-ink-2"><span className="code">{l.sku || 'No SKU'}</span> · {l.order}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      )}

      {data?.last && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft px-5 py-3 text-xs text-ink-2">
          <span>
            Last confirmed {formatWhen(new Date(data.last.at))} by {actorName(data.last.by)}: {plural(data.last.units, 'unit')}, {plural(data.last.orders, 'order')}
          </span>
          <button
            type="button"
            onClick={() => void undo(data.last!.id)}
            disabled={!!busy}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line px-2.5 font-semibold text-ink transition-colors hover:border-kraft disabled:opacity-50"
          >
            {busy === 'undo' ? <Spinner size={12} /> : <IconUndo size={13} />} Undo
          </button>
        </div>
      )}
    </Dialog>
  );
}
