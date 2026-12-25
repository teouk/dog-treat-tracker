/**
 * Turning shop orders into "what left DEPO", kept free of I/O so it can be
 * tested offline (scripts/verify-sales.ts).
 */

export const CHANNELS = ['shopify', 'ebay', 'etsy'] as const;
export type Channel = (typeof CHANNELS)[number];
export const CHANNEL_NAME: Record<Channel, string> = { shopify: 'Shopify', ebay: 'eBay', etsy: 'Etsy' };

/** One product line of one order: the unit that is handled exactly once. */
export type SaleLine = {
  channel: Channel;
  /** "ebay:123": shops number their lines independently, so the shop is part of it. */
  lineId: string;
  orderId: string;
  /** The number the shop shows, e.g. "#1042". */
  order: string;
  sku: string;
  title: string;
  quantity: number;
  orderedAt: string;
};

export type SaleGroup = {
  sku: string;
  name: string;
  variant: string | null;
  depo: number;
  sold: number;
  lines: Array<Pick<SaleLine, 'channel' | 'lineId' | 'order' | 'quantity' | 'orderedAt'>>;
  /**
   * Set when DEPO was typed in after one of these orders came in. If that was
   * a shelf count, the packs may already be missing from it.
   */
  editedAt: string | null;
};

export type ShopStatus = {
  channel: Channel;
  /** setup: no keys on the server. connect: needs someone to allow access. */
  state: 'ok' | 'setup' | 'connect' | 'error';
  error?: string;
  since?: string;
};

export type SalesResponse = {
  shops: ShopStatus[];
  groups: SaleGroup[];
  /** Lines whose SKU is not in the app. Never deducted, never guessed at. */
  unmatched: SaleLine[];
  last: { id: string; at: string; by: string | null; units: number; orders: number } | null;
};

export type StockRow = {
  sku: string; name: string | null; variant: string | null; depo: number; edited_at: string | null;
};

/** Paid for, or guaranteed. A pending order turns up here once it is paid. */
const COUNTED = new Set(['paid', 'partially_paid', 'partially_refunded', 'authorized']);

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * The lines of Shopify's orders that need packing. Left out: cancelled, test,
 * unpaid and refunded orders, gift cards and tips, and lines removed before
 * they were sent (`current_quantity` is what is left after edits and refunds).
 */
export function linesFromShopify(orders: unknown[]): SaleLine[] {
  const out: SaleLine[] = [];
  for (const raw of orders) {
    const o = (raw ?? {}) as Record<string, unknown>;
    if (o.cancelled_at || o.test === true) continue;
    if (!COUNTED.has(text(o.financial_status))) continue;
    for (const rawLine of Array.isArray(o.line_items) ? o.line_items : []) {
      const l = (rawLine ?? {}) as Record<string, unknown>;
      if (l.gift_card === true || l.requires_shipping === false) continue;
      const quantity = Number(l.current_quantity ?? l.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) continue;
      out.push({
        channel: 'shopify',
        lineId: `shopify:${l.id}`,
        orderId: `shopify:${o.id}`,
        order: text(o.name) || String(o.id),
        sku: text(l.sku),
        title: [text(l.title), text(l.variant_title)].filter(Boolean).join(' · ') || 'Untitled product',
        quantity,
        orderedAt: text(o.created_at),
      });
    }
  }
  return out;
}

/**
 * eBay leaves unpaid orders out until they are paid. A cancellation still
 * being decided is held back: if it is refused, the order returns to the list.
 */
export function linesFromEbay(orders: unknown[]): SaleLine[] {
  const out: SaleLine[] = [];
  for (const raw of orders) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const cancel = text((o.cancelStatus as Record<string, unknown> | undefined)?.cancelState);
    if (cancel === 'CANCELED' || cancel === 'IN_PROGRESS') continue;
    if (['PENDING', 'FAILED', 'FULLY_REFUNDED'].includes(text(o.orderPaymentStatus))) continue;
    for (const rawLine of Array.isArray(o.lineItems) ? o.lineItems : []) {
      const l = (rawLine ?? {}) as Record<string, unknown>;
      const quantity = Number(l.quantity);
      if (!Number.isInteger(quantity) || quantity <= 0) continue;
      out.push({
        channel: 'ebay',
        lineId: `ebay:${l.lineItemId}`,
        orderId: `ebay:${o.orderId}`,
        order: text(o.orderId),
        sku: text(l.sku),
        title: text(l.title) || 'Untitled product',
        quantity,
        orderedAt: text(o.creationDate),
      });
    }
  }
  return out;
}

/** Etsy calls an order a receipt and its lines transactions. */
export function linesFromEtsy(receipts: unknown[]): SaleLine[] {
  const out: SaleLine[] = [];
  for (const raw of receipts) {
    const r = (raw ?? {}) as Record<string, unknown>;
    if (r.is_paid === false) continue;
    if (['canceled', 'fully refunded', 'payment processing'].includes(text(r.status).toLowerCase())) continue;
    const created = Number(r.created_timestamp ?? r.create_timestamp);
    for (const rawLine of Array.isArray(r.transactions) ? r.transactions : []) {
      const t = (rawLine ?? {}) as Record<string, unknown>;
      const quantity = Number(t.quantity);
      if (t.is_digital === true || !Number.isInteger(quantity) || quantity <= 0) continue;
      const options = (Array.isArray(t.variations) ? t.variations : [])
        .map(v => text((v as Record<string, unknown> | null)?.formatted_value)).filter(Boolean);
      out.push({
        channel: 'etsy',
        lineId: `etsy:${t.transaction_id}`,
        orderId: `etsy:${r.receipt_id}`,
        order: `#${r.receipt_id}`,
        sku: text(t.sku),
        title: [text(t.title), ...options].filter(Boolean).join(' · ') || 'Untitled product',
        quantity,
        orderedAt: new Date(created * 1000).toISOString(),
      });
    }
  }
  return out;
}

/** "Shopify · 3 orders", or "3 orders (Shopify 2, eBay 1)". Kept with the stock change. */
export function describeOrders(lines: Array<Pick<SaleLine, 'channel' | 'orderId'>>): string {
  const per = CHANNELS
    .map(c => [CHANNEL_NAME[c], new Set(lines.filter(l => l.channel === c).map(l => l.orderId)).size] as const)
    .filter(([, n]) => n > 0);
  const total = per.reduce((n, [, x]) => n + x, 0);
  const label = `${total} order${total === 1 ? '' : 's'}`;
  return per.length === 1 ? `${per[0][0]} · ${label}` : `${label} (${per.map(([name, n]) => `${name} ${n}`).join(', ')})`;
}

const key = (sku: string) => sku.trim().toUpperCase();

/** Match lines to the app's SKUs, exactly but ignoring case, and add them up. */
export function groupSales(lines: SaleLine[], stock: StockRow[]): Pick<SalesResponse, 'groups' | 'unmatched'> {
  const bySku = new Map(stock.map(s => [key(s.sku), s]));
  const groups = new Map<string, SaleGroup>();
  const unmatched: SaleLine[] = [];

  for (const line of lines) {
    const item = line.sku ? bySku.get(key(line.sku)) : undefined;
    if (!item) { unmatched.push(line); continue; }
    let g = groups.get(item.sku);
    if (!g) {
      g = { sku: item.sku, name: item.name || item.sku, variant: item.variant, depo: item.depo, sold: 0, lines: [], editedAt: null };
      groups.set(item.sku, g);
    }
    g.sold += line.quantity;
    g.lines.push({ channel: line.channel, lineId: line.lineId, order: line.order, quantity: line.quantity, orderedAt: line.orderedAt });
    if (item.edited_at && new Date(item.edited_at) > new Date(line.orderedAt)) g.editedAt = item.edited_at;
  }

  return {
    groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name) || a.sku.localeCompare(b.sku)),
    unmatched,
  };
}

export const MAX_DEDUCT = 100_000;

export type ConfirmInput = { lineIds: string[]; dismiss: string[]; deduct: Array<{ sku: string; quantity: number }> };

/**
 * Check a confirmation against what is really open right now. The browser only
 * says which lines it showed and how many to take off; everything recorded
 * about an order comes from the shop.
 */
export function planConfirm(
  input: ConfirmInput,
  open: Pick<SalesResponse, 'groups' | 'unmatched'>,
): { ok: true; lineSkus: Map<string, string>; deduct: Array<{ sku: string; quantity: number }> } | { ok: false; stale: boolean; error: string } {
  const groupOf = new Map(open.groups.flatMap(g => g.lines.map(l => [l.lineId, g.sku] as const)));
  const loose = new Map(open.unmatched.map(l => [l.lineId, l.sku]));
  const stale = { ok: false as const, stale: true, error: 'These orders changed or were already confirmed. The list has been refreshed.' };

  const lineSkus = new Map<string, string>();
  for (const id of input.lineIds) {
    const sku = groupOf.get(id);
    if (!sku) return stale;
    lineSkus.set(id, sku);
  }
  for (const id of input.dismiss) {
    if (!loose.has(id)) return stale;
    lineSkus.set(id, loose.get(id)!);
  }
  if (lineSkus.size === 0) return { ok: false, stale: false, error: 'There is nothing to confirm' };

  const covered = new Set(input.lineIds.map(id => groupOf.get(id)));
  const seen = new Set<string>();
  const deduct: Array<{ sku: string; quantity: number }> = [];
  for (const d of input.deduct) {
    if (!covered.has(d.sku) || seen.has(d.sku)) return { ok: false, stale: false, error: `${d.sku} is not on this list` };
    if (!Number.isInteger(d.quantity) || d.quantity < 0 || d.quantity > MAX_DEDUCT) {
      return { ok: false, stale: false, error: `The quantity for ${d.sku} must be a whole number` };
    }
    seen.add(d.sku);
    if (d.quantity > 0) deduct.push(d);
  }
  return { ok: true, lineSkus, deduct };
}
