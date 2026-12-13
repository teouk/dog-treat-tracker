import { compareBox, thresholdOf, type InventoryItem } from '@/lib/inventory-view';
import { count } from '@/lib/format';
import { displayName } from '@/lib/product-name';

export const RESTOCK_COLUMNS = 'Box No · SKU · Product · DEPO / FBA · Alert';

/** One line per SKU, in shelf order, so the list reads as a walk round the boxes. */
export function restockLines(items: InventoryItem[]): string[] {
  return [...items]
    .sort((a, b) => compareBox(a.box_no, b.box_no) || a.sku.localeCompare(b.sku))
    .map(i => [
      i.box_no ? `#${i.box_no}` : '—',
      i.sku,
      [displayName(i.group_name), i.variant_label].filter(Boolean).join(' '),
      `${count(i.shop_stock || 0)} / ${count(i.fba_quantity || 0)}`,
      String(thresholdOf(i)),
    ].join(' · '));
}

/** The text "Copy restock list" puts on the clipboard. */
export function restockText(items: InventoryItem[], heading: string): string {
  return [heading, RESTOCK_COLUMNS, ...restockLines(items)].join('\n');
}
