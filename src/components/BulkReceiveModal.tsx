'use client';
import { useMemo, useRef, useState } from 'react';
import type { InventoryItem } from '@/lib/inventory-view';
import Dialog from '@/components/Dialog';
import { IconSearch, IconX } from '@/components/Icons';
import { count, plural } from '@/lib/format';

type Line = { sku: string; quantity: string };

type Props = {
  inventory: InventoryItem[];
  onClose: () => void;
  onSaved: (summary: { linesApplied: number; totalUnits: number }) => void;
};

/**
 * Record a pallet delivery: pick products, enter counts, submit once.
 *
 * Search results respond to the keyboard — Enter adds the first match, and
 * focus lands in the new line's quantity — so a long delivery note can be
 * keyed in without reaching for the mouse.
 *
 * The whole delivery posts as a single request so it is applied atomically —
 * a rejected line means nothing is written, rather than half a pallet
 * landing in stock.
 */
export default function BulkReceiveModal({ inventory, onClose, onSaved }: Props) {
  const [reference, setReference] = useState('');
  const [supplier, setSupplier] = useState('');
  const [note, setNote] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  const byLabel = useMemo(() => {
    const map = new Map<string, InventoryItem>();
    for (const item of inventory) map.set(item.sku, item);
    return map;
  }, [inventory]);

  const chosen = useMemo(() => new Set(lines.map(l => l.sku)), [lines]);

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return inventory
      .filter(i =>
        !chosen.has(i.sku) && (
          i.sku.toLowerCase().includes(q) ||
          i.group_name.toLowerCase().includes(q) ||
          (i.variant_label || '').toLowerCase().includes(q) ||
          (i.product_name || '').toLowerCase().includes(q)
        )
      )
      .slice(0, 8);
  }, [inventory, search, chosen]);

  function addLine(sku: string) {
    setLines(prev => [...prev, { sku, quantity: '' }]);
    setSearch('');
    searchRef.current?.focus();
  }

  function setQuantity(sku: string, quantity: string) {
    setLines(prev => prev.map(l => (l.sku === sku ? { ...l, quantity } : l)));
  }

  function removeLine(sku: string) {
    setLines(prev => prev.filter(l => l.sku !== sku));
  }

  const parsedLines = lines.map(l => ({ sku: l.sku, quantity: parseInt(l.quantity, 10) }));
  const validLines = parsedLines.filter(l => Number.isInteger(l.quantity) && l.quantity > 0);
  const ready = lines.length > 0 && validLines.length === lines.length;
  const totalUnits = validLines.reduce((sum, l) => sum + l.quantity, 0);

  async function submit() {
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/receipts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference, supplier, note, items: validLines }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not save delivery');
      onSaved({ linesApplied: data.linesApplied, totalUnits: data.totalUnits });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save delivery');
    } finally {
      setBusy(false);
    }
  }

  const field =
    'w-full rounded-md border border-line bg-raised px-3 py-2 text-sm text-ink ' +
    'outline-none transition-colors placeholder:text-ink-3 focus:border-kraft focus:shadow-[0_0_0_1px_var(--kraft)]';
  const labelCls = 'mb-1.5 block text-sm font-semibold text-ink-2';

  return (
    <Dialog
      open
      onClose={onClose}
      locked={busy}
      title="Receive delivery"
      description="Adds the units to DEPO stock and files a permanent delivery record in History."
      width="xl"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-ink-2">
            {lines.length === 0
              ? 'No products added yet'
              : <><span className="font-bold text-ink">{count(totalUnits)}</span> units across {plural(lines.length, 'product')}</>}
          </p>
          <div className="flex gap-2">
            <button
              onClick={onClose}
              disabled={busy}
              className="rounded-md px-4 py-2 text-sm font-semibold text-ink-2 transition-colors hover:bg-surface hover:text-ink"
            >
              Cancel
            </button>
            <button
              onClick={submit}
              disabled={!ready || busy}
              className="rounded-md bg-kraft px-4 py-2 text-sm font-semibold text-kraft-ink transition-colors hover:bg-kraft-strong disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy ? 'Recording…' : 'Record delivery'}
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-5 px-5 py-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="rcv-ref" className={labelCls}>Reference</label>
            <input id="rcv-ref" className={field} placeholder="PO-2026-114" value={reference} onChange={e => setReference(e.target.value)} />
          </div>
          <div>
            <label htmlFor="rcv-supplier" className={labelCls}>Supplier</label>
            <input id="rcv-supplier" className={field} placeholder="Optional" value={supplier} onChange={e => setSupplier(e.target.value)} />
          </div>
        </div>

        <div>
          <label htmlFor="rcv-search" className={labelCls}>Add products</label>
          <div className="relative">
            <IconSearch size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-3" />
            <input
              id="rcv-search"
              ref={searchRef}
              autoFocus
              className={`${field} pl-9`}
              placeholder="Search by product, variation or SKU"
              value={search}
              autoComplete="off"
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && matches[0]) { e.preventDefault(); addLine(matches[0].sku); }
              }}
            />
            {matches.length > 0 && (
              <ul className="absolute z-10 mt-1 max-h-72 w-full overflow-y-auto rounded-md border border-line bg-raised py-1 shadow-lift">
                {matches.map((item, i) => (
                  <li key={item.sku}>
                    <button
                      onClick={() => addLine(item.sku)}
                      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left transition-colors hover:bg-surface ${i === 0 ? 'bg-surface/60' : ''}`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-ink">
                          {item.group_name}
                          {item.variant_label && <span className="font-normal text-ink-2"> {item.variant_label}</span>}
                        </span>
                        <span className="code block truncate text-xs text-ink-2">{item.sku}</span>
                      </span>
                      <span className="shrink-0 text-xs text-ink-2">
                        <span className="font-semibold text-ink">{count(item.shop_stock || 0)}</span> in DEPO
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {lines.length > 0 && (
          <div className="overflow-hidden rounded-md border border-line">
            <table className="w-full">
              <thead>
                <tr className="border-b border-line bg-raised text-left text-[13px] text-ink-2">
                  <th className="px-3 py-2 font-semibold">Product</th>
                  <th className="w-20 px-3 py-2 text-right font-semibold">In DEPO</th>
                  <th className="w-28 px-3 py-2 text-right font-semibold text-kraft">Received</th>
                  <th className="w-24 px-3 py-2 text-right font-semibold">New DEPO</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line-soft">
                {lines.map(line => {
                  const item = byLabel.get(line.sku);
                  const qty = parseInt(line.quantity, 10);
                  const valid = Number.isInteger(qty) && qty > 0;
                  return (
                    <tr key={line.sku}>
                      <td className="px-3 py-2">
                        <p className="truncate text-sm font-medium text-ink">
                          {item?.group_name || line.sku}
                          {item?.variant_label && <span className="font-normal text-ink-2"> {item.variant_label}</span>}
                        </p>
                        <p className="code truncate text-xs text-ink-2">{line.sku}</p>
                      </td>
                      <td className="px-3 py-2 text-right text-sm text-ink-2">{count(item?.shop_stock || 0)}</td>
                      <td className="depo-band px-3 py-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          autoFocus
                          aria-label={`Units received for ${item?.group_name || line.sku}`}
                          value={line.quantity}
                          onChange={e => setQuantity(line.sku, e.target.value.replace(/[^\d]/g, ''))}
                          onKeyDown={e => {
                            if (e.key === 'Enter') { e.preventDefault(); searchRef.current?.focus(); }
                          }}
                          className={`w-full rounded-md border bg-raised px-2 py-1 text-right text-sm font-semibold text-ink outline-none focus:border-kraft focus:shadow-[0_0_0_1px_var(--kraft)] ${
                            line.quantity && !valid ? 'border-out' : 'border-line'
                          }`}
                        />
                      </td>
                      <td className="px-3 py-2 text-right text-sm font-semibold text-ink">
                        {valid ? count((item?.shop_stock || 0) + qty) : <span className="text-ink-3">–</span>}
                      </td>
                      <td className="px-2 py-2 text-right">
                        <button
                          onClick={() => removeLine(line.sku)}
                          className="grid h-7 w-7 place-items-center rounded text-ink-3 transition-colors hover:bg-raised hover:text-out"
                          aria-label={`Remove ${line.sku}`}
                        >
                          <IconX size={15} />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div>
          <label htmlFor="rcv-note" className={labelCls}>Note</label>
          <textarea
            id="rcv-note"
            rows={2}
            className={field}
            placeholder="Batch numbers, damaged cases, anything worth recording"
            value={note}
            onChange={e => setNote(e.target.value)}
          />
        </div>

        {error && (
          <div role="alert" className="rounded-md border border-[color-mix(in_oklab,var(--out)_45%,var(--line))] bg-[color-mix(in_oklab,var(--out)_9%,var(--surface))] px-3 py-2 text-sm font-medium text-ink">
            {error}
          </div>
        )}
      </div>
    </Dialog>
  );
}
