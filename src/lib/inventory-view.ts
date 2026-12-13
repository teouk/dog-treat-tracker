export type InventoryItem = {
  sku: string;
  product_name: string | null;
  fba_quantity: number;
  shop_stock: number;
  shopify_quantity: number;
  ebay_quantity: number;
  /** Number of eBay listings carrying this SKU; above 1 the quantity is a sum. */
  ebay_listing_count: number;
  /**
   * Units on their way to an Amazon fulfilment centre. Already counted in
   * `fba_quantity` (Amazon's totalQuantity), never added on top of it.
   */
  fba_inbound: number;
  /** The rest of Amazon's breakdown of `fba_quantity`. */
  fba_fulfillable: number;
  fba_reserved: number;
  fba_unfulfillable: number;
  /** Shelf box, e.g. "Y33" or "162". */
  box_no: string | null;
  /** GBP per pack, the master workbook's Paket_Fiyatı. */
  unit_cost: number | null;
  /** Alert level for this SKU; null means LOW_STOCK_THRESHOLD. */
  low_stock_threshold: number | null;
  on_amazon: boolean;
  on_shopify: boolean;
  on_ebay: boolean;
  last_sync_at: string | null;
  shopify_synced_at: string | null;
  ebay_synced_at: string | null;
  variant_label: string | null;
  group_key: string;
  group_name: string;
  group_name_is_override: boolean;
};

export type Channel = 'all' | 'amazon' | 'shopify' | 'ebay';
export type StatusFilter = 'all' | 'in' | 'low' | 'out';
export type Status = 'in' | 'low' | 'out';

/** The alert level for a SKU with no threshold of its own. */
export const LOW_STOCK_THRESHOLD = 10;

/** Out at zero, low at or below the alert level, in stock above it. */
export function statusOf(total: number, threshold: number = LOW_STOCK_THRESHOLD): Status {
  if (total <= 0) return 'out';
  if (total <= threshold) return 'low';
  return 'in';
}

/** The alert level that applies to a SKU. */
export function thresholdOf(item: Pick<InventoryItem, 'low_stock_threshold'>): number {
  return item.low_stock_threshold ?? LOW_STOCK_THRESHOLD;
}

/** A SKU's status against its own alert level. */
export function itemStatus(item: InventoryItem): Status {
  return statusOf(totalStock(item), thresholdOf(item));
}

/**
 * Compare shelf boxes the way people read them: numbers by value, then
 * lettered boxes — 13, 16, 161, Y16, Y33. A SKU with no box sorts last.
 */
export function compareBox(a: string | null, b: string | null): number {
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
}

/** Stock value in GBP: (DEPO + FBA) × unit cost, as GLORIOUS!J113 counts it. */
export function stockValue(item: InventoryItem): { depo: number; fba: number } {
  const cost = item.unit_cost ?? 0;
  return { depo: (item.shop_stock || 0) * cost, fba: (item.fba_quantity || 0) * cost };
}

/**
 * Stock the business actually owns for a SKU: shop floor plus what Amazon
 * holds in its fulfilment centres.
 *
 * Shopify and eBay are deliberately excluded. Both are shop-front figures
 * for units fulfilled out of the same physical shop stock, so adding either
 * would count those units a second time. FBM was removed from the model
 * entirely for the same reason — merchant-fulfilled Amazon orders also ship
 * from the shop, so its quantity was never stock in its own right.
 *
 * The figure does not vary by channel: the channel tabs decide which products
 * are listed, not what "in stock" means for one of them. This matches how the
 * master workbook has always computed Toplam_Stok_Fiyatı.
 */
export function totalStock(item: InventoryItem): number {
  return (item.fba_quantity || 0) + (item.shop_stock || 0);
}

export type ProductGroup = {
  key: string;
  name: string;
  nameIsOverride: boolean;
  items: InventoryItem[];
  fba: number;
  shop: number;
  shopify: number;
  ebay: number;
  /** Variants in this group whose eBay stock spans more than one listing. */
  ebayDuplicates: number;
  total: number;
  status: Status;
  /** The alert level `status` was judged against. */
  threshold: number;
  /** Variants that are individually low or out, even when the group total looks healthy. */
  lowCount: number;
  outCount: number;
};

/**
 * Collapse SKUs into their variant families.
 *
 * A group's status comes from its combined stock, but lowCount/outCount are
 * tracked separately so a family that is healthy in aggregate still surfaces
 * the individual variant that has run out.
 */
export function buildGroups(items: InventoryItem[]): ProductGroup[] {
  const byKey = new Map<string, InventoryItem[]>();
  for (const item of items) {
    const list = byKey.get(item.group_key);
    if (list) list.push(item);
    else byKey.set(item.group_key, [item]);
  }

  const groups: ProductGroup[] = [];
  for (const [key, groupItems] of byKey) {
    let fba = 0, shop = 0, shopify = 0, ebay = 0, ebayDuplicates = 0, lowCount = 0, outCount = 0;

    for (const item of groupItems) {
      fba += item.fba_quantity || 0;
      shop += item.shop_stock || 0;
      // Carried for display only — never added into `total`.
      shopify += item.shopify_quantity || 0;
      ebay += item.ebay_quantity || 0;
      if ((item.ebay_listing_count || 0) > 1) ebayDuplicates++;
      const s = itemStatus(item);
      if (s === 'out') outCount++;
      else if (s === 'low') lowCount++;
    }

    const total = groupItems.reduce((sum, i) => sum + totalStock(i), 0);
    // A family is judged against the highest alert among its SKUs, which is
    // the default of 10 until someone sets one.
    const threshold = Math.max(...groupItems.map(thresholdOf));
    const sorted = groupItems
      .slice()
      .sort((a, b) => (a.variant_label || a.sku).localeCompare(b.variant_label || b.sku, undefined, { numeric: true }));

    groups.push({
      key,
      name: sorted[0]?.group_name || key,
      nameIsOverride: sorted[0]?.group_name_is_override ?? false,
      items: sorted,
      fba, shop, shopify, ebay, ebayDuplicates, total,
      status: statusOf(total, threshold),
      threshold,
      lowCount,
      outCount,
    });
  }

  groups.sort((a, b) => a.name.localeCompare(b.name));
  return groups;
}
