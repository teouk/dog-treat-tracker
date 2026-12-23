/**
 * The stock history feed, shared by /api/history and the History page.
 *
 * Every change to stock lands here as one entry with its line items:
 *   delivery — a pallet booked in with "Receive delivery" (adds to DEPO)
 *   transfer — stock sent to a channel's warehouse (comes off DEPO)
 *   sale     — shop orders confirmed in Sales (comes off DEPO), or their undo
 *   manual   — DEPO figures typed in the Inventory table
 *   sync     — a channel sync that changed FBA, Shopify or eBay quantities
 */
export type MovementType = 'delivery' | 'transfer' | 'sale' | 'manual' | 'sync';
export type Location = 'DEPO' | 'FBA' | 'Shopify' | 'eBay';

export type HistoryLine = {
  sku: string;
  name: string | null;
  variant: string | null;
  before: number;
  delta: number;
  after: number;
  at: string;
  reason: string | null;
};

export type HistoryEntry = {
  id: string;
  type: MovementType;
  at: string;
  by: string | null;
  title: string;
  /** Supplier, shipment name or sync result — the second line of the entry. */
  detail: string | null;
  note: string | null;
  /** Where the units moved. Two locations mean from → to. */
  locations: Location[];
  /** Which location the line items' before/after figures describe. */
  measured: Location;
  ok: boolean;
  net: number;
  lines: HistoryLine[];
};

export type HistoryResponse = {
  entries: HistoryEntry[];
  /** ISO start of the window, or null for all time. */
  since: string | null;
  /** True when a row cap cut the window short. */
  capped: boolean;
};

export const PERIODS = [
  { key: '1', label: 'Today' },
  { key: '7', label: '7 days' },
  { key: '30', label: '30 days' },
  { key: '90', label: '90 days' },
  { key: 'all', label: 'All time' },
] as const;
export type PeriodKey = (typeof PERIODS)[number]['key'];
