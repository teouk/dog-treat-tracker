/**
 * Per-SKU settings that are not stock: shelf box, unit cost and alert level.
 *
 * Shared by PATCH /api/inventory/[sku] and the SKU drawer so the browser and
 * the server agree on what a valid value is. Saving these never touches stock,
 * so it never queues a Google Sheet write or records a stock adjustment.
 */

export const BOX_NO_MAX = 16;
export const UNIT_COST_MAX = 10_000;
export const THRESHOLD_MAX = 100_000;

export type SkuMeta = {
  box_no: string | null;
  unit_cost: number | null;
  low_stock_threshold: number | null;
};

export const META_FIELDS = ['box_no', 'unit_cost', 'low_stock_threshold'] as const;
export type MetaField = (typeof META_FIELDS)[number];

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const blank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/** "#y33 " → "Y33". Blank clears the box. */
export function parseBoxNo(v: unknown): Parsed<string | null> {
  if (blank(v)) return { ok: true, value: null };
  if (typeof v !== 'string' && typeof v !== 'number') return { ok: false, error: 'Box No must be text' };
  const text = String(v).trim().replace(/^#+\s*/, '').replace(/\s+/g, ' ').toUpperCase();
  if (!text) return { ok: true, value: null };
  if (text.length > BOX_NO_MAX) return { ok: false, error: `Box No is at most ${BOX_NO_MAX} characters` };
  if (!/^[A-Z0-9][A-Z0-9 ./-]*$/.test(text)) {
    return { ok: false, error: 'Box No may use letters, digits, spaces, dots, dashes and slashes' };
  }
  return { ok: true, value: text };
}

/** "4.50", "4,50", "£4.5" → 4.5. Blank clears the cost. */
export function parseUnitCost(v: unknown): Parsed<number | null> {
  if (blank(v)) return { ok: true, value: null };
  let n: number;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const text = v.trim().replace(/^£\s*/, '').replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false, error: 'Unit cost must be a price like 4.50' };
    n = Number(text);
  } else return { ok: false, error: 'Unit cost must be a number' };
  if (!Number.isFinite(n) || n < 0) return { ok: false, error: 'Unit cost cannot be negative' };
  if (n > UNIT_COST_MAX) return { ok: false, error: `Unit cost is at most £${UNIT_COST_MAX.toLocaleString('en-GB')}` };
  return { ok: true, value: Math.round(n * 100) / 100 };
}

/** A whole number of units. Blank goes back to the default alert. */
export function parseThreshold(v: unknown): Parsed<number | null> {
  if (blank(v)) return { ok: true, value: null };
  const n = typeof v === 'string' ? Number(v.trim()) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
    return { ok: false, error: 'Alert threshold must be a whole number of units' };
  }
  if (n > THRESHOLD_MAX) return { ok: false, error: `Alert threshold is at most ${THRESHOLD_MAX.toLocaleString('en-GB')}` };
  return { ok: true, value: n };
}

const PARSERS = { box_no: parseBoxNo, unit_cost: parseUnitCost, low_stock_threshold: parseThreshold };

/**
 * The settings present in a request body, validated. Absent keys are left
 * out (unchanged); a key sent as null or blank clears that setting.
 */
export function parseMetaUpdate(body: Record<string, unknown>): Parsed<Partial<SkuMeta>> {
  const out: Partial<SkuMeta> = {};
  for (const field of META_FIELDS) {
    if (!(field in body)) continue;
    const r = PARSERS[field](body[field]);
    if (!r.ok) return r;
    (out as Record<MetaField, unknown>)[field] = r.value;
  }
  return { ok: true, value: out };
}

export function hasMetaFields(body: Record<string, unknown>): boolean {
  return META_FIELDS.some(f => f in body);
}

// --------------------------------------------------------------------------
// The drawer's read model
// --------------------------------------------------------------------------

export type SkuEventKind = 'manual' | 'undo' | 'delivery' | 'transfer' | 'sale' | 'sync';

export type SkuEvent = {
  id: string;
  kind: SkuEventKind;
  at: string;
  by: string | null;
  /** Where the figure moved: DEPO for edits, deliveries and transfers. */
  location: 'DEPO' | 'FBA' | 'Shopify' | 'eBay';
  label: string;
  before: number;
  after: number;
  delta: number;
  ok: boolean;
};

export type SkuDetail = {
  sku: string;
  fnsku: string | null;
  asin: string | null;
  amazon_status: string | null;
  events: SkuEvent[];
};
