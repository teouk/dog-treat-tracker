'use client';
import Dialog from '@/components/Dialog';
import BoxBadge from '@/components/BoxBadge';
import type { InventoryItem } from '@/lib/inventory-view';
import { count, plural } from '@/lib/format';
import { displayName } from '@/lib/product-name';

type Props = {
  open: boolean;
  /** SKUs with stock but no unit cost. */
  items: InventoryItem[];
  onClose: () => void;
  /** Opens the SKU's details, where its unit cost is set. */
  onOpenSku: (sku: string) => void;
};

/**
 * Which SKUs the "unpriced" note in Stock value is about, and the way to price
 * them. The details drawer opens on top, so a saved cost takes its SKU off
 * this list and the next one is still here.
 */
export default function UnpricedDialog({ open, items, onClose, onOpenSku }: Props) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={items.length ? `${plural(items.length, 'SKU')} without a unit cost` : 'Every SKU is priced'}
      description={
        items.length
          ? 'In stock, but counted as £0 in Stock value until a cost is set.'
          : 'All stock now counts towards Stock value.'
      }
    >
      {items.length > 0 && (
        <ul className="divide-y divide-line-soft">
          {items.map(item => (
            <li key={item.sku} className="flex items-center gap-4 px-5 py-3.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-ink" title={item.product_name ?? undefined}>
                  {displayName(item.group_name)}
                  {item.variant_label && <span className="font-medium text-ink-2"> · {item.variant_label}</span>}
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-2">
                  <span className="code">{item.sku}</span>
                  <BoxBadge box={item.box_no} />
                  <span className="text-ink-3">
                    DEPO {count(item.shop_stock || 0)} · FBA {count(item.fba_quantity || 0)}
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => onOpenSku(item.sku)}
                aria-haspopup="dialog"
                aria-label={`Set the unit cost for ${item.sku}`}
                className="inline-flex h-9 shrink-0 items-center rounded-md border border-line bg-raised px-3 text-[13px] font-semibold text-ink transition-colors hover:border-kraft"
              >
                Set cost
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
