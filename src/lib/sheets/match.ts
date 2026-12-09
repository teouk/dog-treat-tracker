import { COLUMN_SPECS, type ColumnKey } from '@/lib/workbook/schema';
import { normalizeHeader, parseFlexibleDecimal } from '@/lib/workbook/turkish';
import { resolveRowDispositions } from '@/lib/workbook/stock-sync';
import type { CellValue } from './client';
import {
  IDENTITY_COLUMNS, SHEET_FIRST_DATA_ROW, SHEET_LAST_ROW, STOCK_COLUMNS, VALUATION_LAST_ROW,
  quoteTab, type StockColumn, type StockField,
} from './config';

/**
 * Pure logic for the bridge sync: read the layout, decide which sheet row is
 * which app SKU, and plan the cell writes. No I/O lives here, so every rule
 * can be exercised offline by scripts/verify-sheets-sync.ts.
 */

// --------------------------------------------------------------------------
// Layout
// --------------------------------------------------------------------------

export class SheetLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetLayoutError';
  }
}

export type SheetLayout = {
  skuColumn: string;
  fnskuColumn: string | null;
  productColumn: string | null;
  /** Row-1 header text for A–I, as found. */
  headers: Record<string, string>;
};

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'] as const;
const colIndex = (letter: string) => letter.charCodeAt(0) - 65;

const STOCK_KEYS: Record<StockField, { key: ColumnKey; label: string }> = {
  depot: { key: 'depotStock', label: 'Depot On Hand' },
  shopify: { key: 'shopifyQty', label: 'Shopify Qty' },
  amazon: { key: 'amazonQty', label: 'Amazon_Qty_UK' },
};

function aliasesFor(key: ColumnKey): Set<string> {
  return new Set(COLUMN_SPECS.find(s => s.key === key)?.aliases ?? []);
}

export function cellText(value: CellValue | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/**
 * Check the header row before anything is written.
 *
 * The three stock columns are fixed at G, H and I — the master workbook's
 * IMPORTRANGE and formulas depend on that — so their headers must match
 * exactly (an alias verbatim, after normalisation). The SKU, FNSKU and product
 * columns are found by header anywhere in B–F, because the sheet's own order
 * there is not certain. Anything unexpected throws: the sync never guesses
 * which column holds stock.
 */
export function resolveSheetLayout(grid: CellValue[][], tabName = 'the stock tab'): SheetLayout {
  const headerRow = grid[0] ?? [];
  const headers: Record<string, string> = {};
  for (const letter of LETTERS) headers[letter] = cellText(headerRow[colIndex(letter)]);

  const problems: string[] = [];

  for (const [field, letter] of Object.entries(STOCK_COLUMNS) as Array<[StockField, StockColumn]>) {
    const { key, label } = STOCK_KEYS[field];
    if (!aliasesFor(key).has(normalizeHeader(headers[letter]))) {
      problems.push(`${letter}1 should be "${label}" but reads "${headers[letter]}"`);
    }
  }

  const find = (key: ColumnKey) =>
    IDENTITY_COLUMNS.filter(letter => aliasesFor(key).has(normalizeHeader(headers[letter])));

  const skuColumns = find('sku');
  if (skuColumns.length === 0) problems.push('no "Item" (SKU) header in B1:F1');
  if (skuColumns.length > 1) problems.push(`more than one SKU-like header (${skuColumns.join(', ')})`);

  if (problems.length > 0) {
    const found = LETTERS.map(l => `${l}="${headers[l]}"`).join(' ');
    throw new SheetLayoutError(
      `Refusing to write: the header row of ${tabName} does not match the expected layout — ` +
      `${problems.join('; ')}. Headers found: ${found}`,
    );
  }

  const fnskuColumns = find('fnsku');
  const productColumns = find('productName');
  return {
    skuColumn: skuColumns[0],
    fnskuColumn: fnskuColumns.length === 1 ? fnskuColumns[0] : null,
    productColumn: productColumns.length === 1 ? productColumns[0] : null,
    headers,
  };
}

// --------------------------------------------------------------------------
// Rows
// --------------------------------------------------------------------------

export type SheetRow = {
  rowNumber: number;
  sku: string;
  fnsku: string;
  product: string;
  values: Record<StockField, CellValue>;
  formulas: Record<StockField, boolean>;
  /** False for a row with nothing in A–I, which is not worth reporting. */
  hasContent: boolean;
};

const FIELDS: StockField[] = ['depot', 'shopify', 'amazon'];

function isFormula(value: CellValue | undefined): boolean {
  return typeof value === 'string' && value.trim().startsWith('=');
}

export function extractSheetRows(
  grid: CellValue[][],
  layout: SheetLayout,
  lastRow: number = SHEET_LAST_ROW,
): SheetRow[] {
  const rows: SheetRow[] = [];
  for (let r = SHEET_FIRST_DATA_ROW; r <= lastRow; r++) {
    const raw = grid[r - 1] ?? [];
    const at = (letter: string | null) => (letter ? raw[colIndex(letter)] : undefined);
    const values = {} as Record<StockField, CellValue>;
    const formulas = {} as Record<StockField, boolean>;
    for (const field of FIELDS) {
      const v = at(STOCK_COLUMNS[field]);
      values[field] = v === undefined ? null : v;
      formulas[field] = isFormula(v);
    }
    rows.push({
      rowNumber: r,
      sku: cellText(at(layout.skuColumn)),
      fnsku: cellText(at(layout.fnskuColumn)),
      product: cellText(at(layout.productColumn)),
      values,
      formulas,
      hasContent: raw.some(v => cellText(v) !== ''),
    });
  }
  return rows;
}

/**
 * A stock cell as a number. Blank is 0 (the master formula treats it so);
 * text that is not plainly a number is `null`, which always counts as a
 * difference and gets corrected.
 */
export function readQuantity(value: CellValue): number | null {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return null;
  const text = value.trim();
  if (text === '') return 0;
  if (!/^-?[\d\s.,]+$/.test(text)) return null;
  return parseFlexibleDecimal(text);
}

// --------------------------------------------------------------------------
// Matching
// --------------------------------------------------------------------------

export type InventoryRecord = {
  sku: string;
  fnsku: string | null;
  name: string | null;
  shop_stock: number;
  shopify_quantity: number;
  fba_quantity: number;
};

export type SkuAlias = { sheet_sku: string; app_sku: string; target_row: number | null };

export type MatchBasis = 'pin' | 'sku' | 'alias' | 'fnsku';
export type MatchedRow = { rowNumber: number; sheetSku: string; appSku: string; by: MatchBasis };

export type UntouchedReason =
  | 'no-sku' | 'duplicate' | 'duplicate-unresolved' | 'stale-pin' | 'ambiguous';
export type UntouchedRow = { rowNumber: number; sheetSku: string; reason: UntouchedReason; detail: string };

export type UnmatchedRow = {
  rowNumber: number;
  sheetSku: string;
  fnsku: string;
  product: string;
  reason: string;
  /** Punctuation-only near match. Never written until accepted as an alias. */
  suggestion: string | null;
};

export type FnskuMismatch = {
  rowNumber: number; sheetSku: string; appSku: string; sheetFnsku: string; appFnsku: string;
};

export type MatchResult = {
  matched: MatchedRow[];
  unmatched: UnmatchedRow[];
  untouched: UntouchedRow[];
  /** App SKUs with DEPO + FBA > 0 that no sheet row refers to. */
  unlisted: InventoryRecord[];
  /** Matched rows past the master workbook's valued range (J2:J112). */
  outsideValuation: MatchedRow[];
  fnskuMismatches: FnskuMismatch[];
  warnings: string[];
};

/** SKUs compare case-insensitively and without surrounding space. */
export function skuKey(sku: string): string {
  return sku.trim().toUpperCase();
}

/** Letters and digits only — used for suggestions, never for writing. */
export function looseKey(sku: string): string {
  return sku.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const PRIORITY: Record<MatchBasis, number> = { pin: 0, sku: 1, alias: 2, fnsku: 3 };

function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Decide which app SKU each sheet row represents.
 *
 *   1. A confirmed alias (`sheet_sku_aliases`), optionally pinned to a row
 *   2. The same SKU, ignoring case and surrounding space
 *   3. The same FNSKU, when exactly one app SKU carries it
 *
 * Anything else is reported, with a punctuation-only suggestion where one
 * exists, and left untouched. A SKU the sheet lists twice is written to its
 * pinned row, or failing that to the only row already holding stock
 * (`resolveRowDispositions`), or to neither. Two rows resolving to the same
 * app SKU never both get written.
 */
export function matchSheet(
  rows: SheetRow[],
  inventory: InventoryRecord[],
  aliases: SkuAlias[],
): MatchResult {
  const invBySku = new Map(inventory.map(r => [skuKey(r.sku), r]));
  const invByFnsku = new Map<string, InventoryRecord[]>();
  const invByLoose = new Map<string, InventoryRecord[]>();
  for (const r of inventory) {
    if (r.fnsku?.trim()) pushTo(invByFnsku, skuKey(r.fnsku), r);
    pushTo(invByLoose, looseKey(r.sku), r);
  }
  const aliasBySheet = new Map(aliases.map(a => [skuKey(a.sheet_sku), a]));

  const untouched: UntouchedRow[] = [];
  const warnings: string[] = [];

  const byKey = new Map<string, SheetRow[]>();
  for (const row of rows) {
    if (!row.sku) {
      if (row.hasContent) {
        untouched.push({ rowNumber: row.rowNumber, sheetSku: '', reason: 'no-sku', detail: 'no SKU in the Item column' });
      }
      continue;
    }
    pushTo(byKey, skuKey(row.sku), row);
  }

  // --- which row of each sheet SKU is live
  const live: Array<{ row: SheetRow; pinned: boolean }> = [];
  const unpinnedDuplicates: SheetRow[] = [];

  for (const [key, group] of byKey) {
    const pin = aliasBySheet.get(key)?.target_row ?? null;
    if (pin !== null) {
      const target = group.find(r => r.rowNumber === pin);
      if (!target) {
        for (const r of group) {
          untouched.push({
            rowNumber: r.rowNumber, sheetSku: r.sku, reason: 'stale-pin',
            detail: `pinned to row ${pin}, which no longer carries ${group[0].sku} — re-pin it`,
          });
        }
        continue;
      }
      live.push({ row: target, pinned: true });
      for (const r of group) {
        if (r !== target) {
          untouched.push({
            rowNumber: r.rowNumber, sheetSku: r.sku, reason: 'duplicate',
            detail: `duplicate of row ${pin}, which is pinned`,
          });
        }
      }
      continue;
    }
    if (group.length === 1) live.push({ row: group[0], pinned: false });
    else unpinnedDuplicates.push(...group);
  }

  if (unpinnedDuplicates.length > 0) {
    const dispositions = resolveRowDispositions(unpinnedDuplicates.map(r => ({
      rowNumber: r.rowNumber,
      sku: r.sku,
      depot: readQuantity(r.values.depot) ?? 0,
      shopify: readQuantity(r.values.shopify) ?? 0,
      amazon: readQuantity(r.values.amazon) ?? 0,
    })));
    warnings.push(...dispositions.warnings);
    const unresolved = new Set(dispositions.duplicateUnresolved);
    for (const r of unpinnedDuplicates) {
      if (unresolved.has(r.rowNumber)) {
        untouched.push({
          rowNumber: r.rowNumber, sheetSku: r.sku, reason: 'duplicate-unresolved',
          detail: 'SKU is on several rows and none (or more than one) holds stock — pin one with sheets:aliases --pin',
        });
      } else if (dispositions.ignoredRows.has(r.rowNumber)) {
        untouched.push({
          rowNumber: r.rowNumber, sheetSku: r.sku, reason: 'duplicate',
          detail: 'empty twin of the row holding stock — pin the live row to make this permanent',
        });
      } else {
        live.push({ row: r, pinned: false });
      }
    }
  }

  // --- the app SKU behind each live row
  const unmatched: UnmatchedRow[] = [];
  const fnskuMismatches: FnskuMismatch[] = [];
  const candidates: MatchedRow[] = [];

  for (const { row, pinned } of live) {
    const key = skuKey(row.sku);
    const alias = aliasBySheet.get(key);
    let record: InventoryRecord | undefined;
    let by: MatchBasis | null = null;

    if (alias) {
      record = invBySku.get(skuKey(alias.app_sku));
      if (!record) {
        unmatched.push({
          rowNumber: row.rowNumber, sheetSku: row.sku, fnsku: row.fnsku, product: row.product,
          reason: `alias points to ${alias.app_sku}, which is not in the app`, suggestion: null,
        });
        continue;
      }
      by = pinned ? 'pin' : skuKey(alias.app_sku) === key ? 'sku' : 'alias';
    } else if ((record = invBySku.get(key))) {
      by = 'sku';
    } else if (row.fnsku) {
      const sameFnsku = invByFnsku.get(skuKey(row.fnsku));
      if (sameFnsku?.length === 1) {
        record = sameFnsku[0];
        by = 'fnsku';
      }
    }

    if (!record || !by) {
      const loose = invByLoose.get(looseKey(row.sku)) ?? [];
      let suggestion: string | null = null;
      if (loose.length === 1) {
        const candidate = loose[0];
        const conflict = row.fnsku && candidate.fnsku && skuKey(row.fnsku) !== skuKey(candidate.fnsku);
        if (!conflict) suggestion = candidate.sku;
      }
      unmatched.push({
        rowNumber: row.rowNumber, sheetSku: row.sku, fnsku: row.fnsku, product: row.product,
        reason: row.fnsku ? 'neither the SKU nor the FNSKU is in the app' : 'SKU is not in the app',
        suggestion,
      });
      continue;
    }

    if (row.fnsku && record.fnsku && skuKey(row.fnsku) !== skuKey(record.fnsku)) {
      fnskuMismatches.push({
        rowNumber: row.rowNumber, sheetSku: row.sku, appSku: record.sku,
        sheetFnsku: row.fnsku, appFnsku: record.fnsku,
      });
    }
    candidates.push({ rowNumber: row.rowNumber, sheetSku: row.sku, appSku: record.sku, by });
  }

  // --- at most one row per app SKU
  const byApp = new Map<string, MatchedRow[]>();
  for (const c of candidates) pushTo(byApp, skuKey(c.appSku), c);

  const matched: MatchedRow[] = [];
  for (const [, group] of byApp) {
    if (group.length === 1) { matched.push(group[0]); continue; }
    const best = Math.min(...group.map(c => PRIORITY[c.by]));
    const winners = group.filter(c => PRIORITY[c.by] === best);
    if (winners.length === 1) {
      matched.push(winners[0]);
      for (const c of group) {
        if (c === winners[0]) continue;
        untouched.push({
          rowNumber: c.rowNumber, sheetSku: c.sheetSku, reason: 'ambiguous',
          detail: `${c.appSku} is already written to row ${winners[0].rowNumber} (matched by ${winners[0].by})`,
        });
      }
    } else {
      for (const c of group) {
        untouched.push({
          rowNumber: c.rowNumber, sheetSku: c.sheetSku, reason: 'ambiguous',
          detail: `rows ${group.map(g => g.rowNumber).join(', ')} all resolve to ${c.appSku}`,
        });
      }
    }
  }
  matched.sort((a, b) => a.rowNumber - b.rowNumber);

  // A suggestion is only useful if its target is still free and unique.
  const matchedApp = new Set(matched.map(m => skuKey(m.appSku)));
  const suggestionCount = new Map<string, number>();
  for (const u of unmatched) {
    if (u.suggestion) suggestionCount.set(skuKey(u.suggestion), (suggestionCount.get(skuKey(u.suggestion)) ?? 0) + 1);
  }
  for (const u of unmatched) {
    if (!u.suggestion) continue;
    const k = skuKey(u.suggestion);
    if (matchedApp.has(k) || (suggestionCount.get(k) ?? 0) > 1) u.suggestion = null;
  }
  unmatched.sort((a, b) => a.rowNumber - b.rowNumber);
  untouched.sort((a, b) => a.rowNumber - b.rowNumber);

  // --- stocked app SKUs the sheet does not mention at all
  const referenced = new Set(matchedApp);
  for (const key of byKey.keys()) {
    referenced.add(key);
    const alias = aliasBySheet.get(key);
    if (alias) referenced.add(skuKey(alias.app_sku));
  }
  const unlisted = inventory
    .filter(r => r.shop_stock + r.fba_quantity > 0 && !referenced.has(skuKey(r.sku)))
    .sort((a, b) => (b.shop_stock + b.fba_quantity) - (a.shop_stock + a.fba_quantity));

  return {
    matched,
    unmatched,
    untouched,
    unlisted,
    outsideValuation: matched.filter(m => m.rowNumber > VALUATION_LAST_ROW),
    fnskuMismatches,
    warnings,
  };
}

// --------------------------------------------------------------------------
// Planning writes
// --------------------------------------------------------------------------

export type CellWrite = {
  range: string;
  rowNumber: number;
  column: StockColumn;
  field: StockField;
  appSku: string;
  from: CellValue;
  to: number;
};

export type WritePlan = {
  writes: CellWrite[];
  formulaSkipped: Array<{ rowNumber: number; column: StockColumn; appSku: string }>;
  rowsChanged: number;
};

/** What the app says each stock column should hold for one SKU. */
export function desiredValues(record: InventoryRecord): Record<StockField, number> {
  const int = (v: number) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);
  return {
    depot: int(record.shop_stock),
    shopify: int(record.shopify_quantity),
    amazon: int(record.fba_quantity),
  };
}

/**
 * The cells that differ from the app, and nothing else. A cell holding a
 * formula is never overwritten — it is reported instead.
 */
export function planStockWrites(
  rows: SheetRow[],
  matched: MatchedRow[],
  inventory: InventoryRecord[],
  tabName: string,
): WritePlan {
  const byRow = new Map(rows.map(r => [r.rowNumber, r]));
  const invBySku = new Map(inventory.map(r => [skuKey(r.sku), r]));
  const writes: CellWrite[] = [];
  const formulaSkipped: WritePlan['formulaSkipped'] = [];
  let rowsChanged = 0;

  for (const m of matched) {
    const row = byRow.get(m.rowNumber);
    const record = invBySku.get(skuKey(m.appSku));
    if (!row || !record) continue;
    const want = desiredValues(record);
    let changed = false;

    for (const field of FIELDS) {
      const column = STOCK_COLUMNS[field];
      if (row.formulas[field]) {
        formulaSkipped.push({ rowNumber: m.rowNumber, column, appSku: record.sku });
        continue;
      }
      if (readQuantity(row.values[field]) === want[field]) continue;
      writes.push({
        range: `${quoteTab(tabName)}!${column}${m.rowNumber}`,
        rowNumber: m.rowNumber,
        column,
        field,
        appSku: record.sku,
        from: row.values[field],
        to: want[field],
      });
      changed = true;
    }
    if (changed) rowsChanged++;
  }

  return { writes, formulaSkipped, rowsChanged };
}

export class UnsafeWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeWriteError';
  }
}

/**
 * The last check before a write request is built: every cell must be G, H or
 * I, on a data row, on a row this same read matched, holding a whole number,
 * and written once. A failure here is a bug, so it throws rather than
 * dropping the offending cell — nothing in the batch is sent.
 */
export function assertSafeStockWrites(
  writes: CellWrite[],
  tabName: string,
  matchedRows: Set<number>,
): void {
  const prefix = `${quoteTab(tabName)}!`;
  const seen = new Set<string>();
  for (const w of writes) {
    if (!w.range.startsWith(prefix)) {
      throw new UnsafeWriteError(`Write to ${w.range} is outside ${tabName}`);
    }
    const ref = w.range.slice(prefix.length);
    const m = /^([GHI])(\d+)$/.exec(ref);
    if (!m) throw new UnsafeWriteError(`Write to ${w.range} is not a single G, H or I cell`);
    const row = Number(m[2]);
    if (row < SHEET_FIRST_DATA_ROW || row > SHEET_LAST_ROW) {
      throw new UnsafeWriteError(`Write to ${w.range} is outside rows ${SHEET_FIRST_DATA_ROW}–${SHEET_LAST_ROW}`);
    }
    if (m[1] !== w.column || row !== w.rowNumber) {
      throw new UnsafeWriteError(`Write to ${w.range} does not match its planned cell`);
    }
    if (!matchedRows.has(row)) {
      throw new UnsafeWriteError(`Write to ${w.range} targets a row that was not matched to a SKU`);
    }
    if (!Number.isSafeInteger(w.to)) {
      throw new UnsafeWriteError(`Write to ${w.range} is not a whole number (${String(w.to)})`);
    }
    if (seen.has(ref)) throw new UnsafeWriteError(`${w.range} is written twice in one batch`);
    seen.add(ref);
  }
}
