/**
 * Fill per-SKU settings from the business's own records:
 *
 *   Box No     from the bridge sheet's Box No column (read only — nothing is
 *              ever written to the sheet)
 *   unit cost  from the master workbook's Paket_Fiyatı, or a CSV
 *
 * Both are dry runs unless `apply` is set, and both fill only empty values:
 * a Box No or cost someone already typed in the app wins unless `force`.
 */
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';
import { parseBoxNo, parseUnitCost } from '@/lib/sku-meta';
import { getSheetsConfig, quoteTab, SHEET_LAST_ROW } from '@/lib/sheets/config';
import { getSpreadsheetMeta, getValues } from '@/lib/sheets/client';
import { cellText, extractSheetRows, matchSheet, resolveSheetLayout } from '@/lib/sheets/match';
import { loadAliases, loadInventory } from '@/lib/sheets/sync';
import { normalizeHeader } from '@/lib/workbook/turkish';
import { getWorkbookStore } from '@/lib/workbook/store';
import { readSheetGrid } from '@/lib/workbook/read';
import { columnLetter, resolveLayout } from '@/lib/workbook/resolve-layout';
import { extractRows, resolveRowDispositions } from '@/lib/workbook/stock-sync';

export type MetaChange<T> = { sku: string; from: T | null; to: T; source: string };

export type MetaImportResult<T> = {
  apply: boolean;
  force: boolean;
  source: string;
  /** Source rows that carried a value and matched an app SKU. */
  considered: number;
  unchanged: number;
  changes: MetaChange<T>[];
  /** Already set in the app to something else; left alone without `force`. */
  kept: MetaChange<T>[];
  /** Values that could not be read, with the reason. */
  invalid: Array<{ source: string; value: string; error: string }>;
  /** Source rows with a value but no app SKU to put it on. */
  unmatched: string[];
  warnings: string[];
};

type Candidate<T> = { sku: string; value: T; source: string };

/**
 * Compare candidates with what the app holds and, when applying, write them.
 * Shared by both imports so they decide "fill, keep or overwrite" alike.
 */
async function reconcile<T extends string | number>(
  field: 'box_no' | 'unit_cost',
  candidates: Candidate<T>[],
  opts: { apply: boolean; force: boolean },
  base: Pick<MetaImportResult<T>, 'source' | 'invalid' | 'unmatched' | 'warnings'>,
): Promise<MetaImportResult<T>> {
  const sql = getDb();
  const rows = (await sql.query(
    // `field` is one of two literal column names, never user input.
    field === 'box_no'
      ? `SELECT sku, NULLIF(btrim(box_no), '') AS value FROM inventory`
      : `SELECT sku, unit_cost::float8 AS value FROM inventory`,
  )) as Array<{ sku: string; value: T | null }>;
  const current = new Map(rows.map(r => [r.sku, r.value]));

  const changes: MetaChange<T>[] = [];
  const kept: MetaChange<T>[] = [];
  let unchanged = 0;
  const seen = new Set<string>();

  for (const c of candidates) {
    if (seen.has(c.sku)) {
      base.warnings.push(`${c.sku} appears more than once in ${base.source}; only the first value was used.`);
      continue;
    }
    seen.add(c.sku);
    const from = current.get(c.sku) ?? null;
    if (from === c.value) unchanged++;
    else if (from !== null && !opts.force) kept.push({ sku: c.sku, from, to: c.value, source: c.source });
    else changes.push({ sku: c.sku, from, to: c.value, source: c.source });
  }

  if (opts.apply && changes.length > 0) {
    const BATCH = 20;
    for (let i = 0; i < changes.length; i += BATCH) {
      await Promise.all(changes.slice(i, i + BATCH).map(c =>
        field === 'box_no'
          ? sql`UPDATE inventory SET box_no = ${c.to as string} WHERE sku = ${c.sku}`
          : sql`UPDATE inventory SET unit_cost = ${c.to as number} WHERE sku = ${c.sku}`,
      ));
    }
  }

  return {
    apply: opts.apply,
    force: opts.force,
    considered: candidates.length,
    unchanged,
    changes,
    kept,
    ...base,
  };
}

// --------------------------------------------------------------------------
// Box No from the bridge sheet
// --------------------------------------------------------------------------

/** Normalised headers that mean "the shelf box", most likely first. */
const BOX_HEADERS = new Set([
  'box no', 'box', 'box number', 'box nr', 'box num', 'box id',
  'kutu', 'kutu no', 'koli', 'koli no', 'raf', 'raf no', 'shelf', 'location',
]);

/** Columns searched for the Box No header. The stock columns G–I never are. */
const BOX_SEARCH = ['A', 'B', 'C', 'D', 'E', 'F'] as const;

export async function importBoxNumbers(opts: { apply: boolean; force: boolean }): Promise<MetaImportResult<string>> {
  const state = getSheetsConfig();
  if (state.status !== 'ready') {
    throw new Error(
      state.status === 'off'
        ? `The Google Sheets settings are not available here: ${state.reason}`
        : `The Google Sheets settings are not usable: ${state.error}`,
    );
  }
  const config = state.config;
  await ensureSchema();

  const meta = await getSpreadsheetMeta(config);
  const range = `${quoteTab(config.tabName)}!A1:I${SHEET_LAST_ROW}`;
  // Values as shown, for the box; formulas, for the layout check the stock
  // sync itself relies on — so both see the same rows and the same matches.
  const [shown, formulas, inventory, aliases] = await Promise.all([
    getValues(config, range, 'UNFORMATTED_VALUE'),
    getValues(config, range, 'FORMULA'),
    loadInventory(),
    loadAliases(),
  ]);

  const layout = resolveSheetLayout(formulas, `"${config.tabName}"`);
  const header = shown[0] ?? [];
  const boxColumns = BOX_SEARCH.filter(letter => {
    const text = cellText(header[letter.charCodeAt(0) - 65]);
    return letter !== layout.skuColumn && BOX_HEADERS.has(normalizeHeader(text));
  });
  if (boxColumns.length !== 1) {
    const found = BOX_SEARCH.map(l => `${l}="${cellText(header[l.charCodeAt(0) - 65])}"`).join(' ');
    throw new Error(
      boxColumns.length === 0
        ? `No Box No column found in A1:F1 of "${config.tabName}". Headers found: ${found}`
        : `More than one Box No-like column (${boxColumns.join(', ')}) in "${config.tabName}". Headers found: ${found}`,
    );
  }
  const boxCol = boxColumns[0];
  const boxIndex = boxCol.charCodeAt(0) - 65;

  const rows = extractSheetRows(formulas, layout);
  const match = matchSheet(rows, inventory, aliases);
  const byRow = new Map(match.matched.map(m => [m.rowNumber, m]));

  const candidates: Candidate<string>[] = [];
  const invalid: MetaImportResult<string>['invalid'] = [];
  const unmatched: string[] = [];

  for (const row of rows) {
    const raw = cellText((shown[row.rowNumber - 1] ?? [])[boxIndex]);
    if (!raw) continue;
    const where = `row ${row.rowNumber}`;
    const m = byRow.get(row.rowNumber);
    if (!m) {
      if (row.sku) unmatched.push(`${row.sku} (${where})`);
      continue;
    }
    const parsed = parseBoxNo(raw);
    if (!parsed.ok) { invalid.push({ source: `${m.appSku} (${where})`, value: raw, error: parsed.error }); continue; }
    if (parsed.value) candidates.push({ sku: m.appSku, value: parsed.value, source: where });
  }

  return reconcile('box_no', candidates, opts, {
    source: `"${meta.title}" › ${config.tabName}, column ${boxCol} ("${cellText(header[boxIndex])}")`,
    invalid,
    unmatched,
    warnings: [],
  });
}

// --------------------------------------------------------------------------
// Unit cost from the master workbook, or a CSV
// --------------------------------------------------------------------------

export async function importUnitCostsFromWorkbook(
  opts: { apply: boolean; force: boolean; sheetName?: string },
): Promise<MetaImportResult<number>> {
  const store = getWorkbookStore();
  const grid = await readSheetGrid(await store.read(), opts.sheetName);
  const layout = resolveLayout(grid);
  const rows = extractRows(grid, layout);
  const dispositions = resolveRowDispositions(rows);
  const warnings = [...layout.warnings, ...dispositions.warnings];

  await ensureSchema();
  const sql = getDb();
  const skus = (await sql`SELECT sku FROM inventory`) as Array<{ sku: string }>;
  const bySku = new Map(skus.map(r => [r.sku.trim().toUpperCase(), r.sku]));

  const candidates: Candidate<number>[] = [];
  const invalid: MetaImportResult<number>['invalid'] = [];
  const unmatched: string[] = [];

  for (const row of rows) {
    if (!row.sku || dispositions.ignoredRows.has(row.rowNumber)) continue;
    // A blank or zero price is an unpriced row, not a free product.
    if (!(row.unitPrice > 0)) continue;
    const sku = bySku.get(row.sku.trim().toUpperCase());
    if (!sku) { unmatched.push(`${row.sku} (row ${row.rowNumber})`); continue; }
    const parsed = parseUnitCost(row.unitPrice);
    if (!parsed.ok || parsed.value === null) {
      invalid.push({ source: `${sku} (row ${row.rowNumber})`, value: String(row.unitPrice), error: parsed.ok ? 'blank' : parsed.error });
      continue;
    }
    candidates.push({ sku, value: parsed.value, source: `row ${row.rowNumber}` });
  }

  return reconcile('unit_cost', candidates, opts, {
    source: `${store.describe()}, column ${layout.columns.unitPrice ? columnLetter(layout.columns.unitPrice.index) : '?'}`,
    invalid,
    unmatched,
    warnings,
  });
}

/**
 * `sku,unit_cost` per line. A header line, blank lines and `#` comments are
 * skipped; a semicolon works as the separator too, as Excel exports it in
 * some locales.
 */
export async function importUnitCostsFromCsv(
  text: string,
  fileName: string,
  opts: { apply: boolean; force: boolean },
): Promise<MetaImportResult<number>> {
  await ensureSchema();
  const sql = getDb();
  const skus = (await sql`SELECT sku FROM inventory`) as Array<{ sku: string }>;
  const bySku = new Map(skus.map(r => [r.sku.trim().toUpperCase(), r.sku]));

  const candidates: Candidate<number>[] = [];
  const invalid: MetaImportResult<number>['invalid'] = [];
  const unmatched: string[] = [];

  text.split(/\r?\n/).forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const cut = trimmed.search(/[;,\t]/);
    const unquote = (v: string) => v.trim().replace(/^"|"$/g, '');
    const rawSku = unquote(cut < 0 ? trimmed : trimmed.slice(0, cut));
    const rawCost = cut < 0 ? '' : unquote(trimmed.slice(cut + 1));
    if (i === 0 && /sku/i.test(rawSku) && !bySku.has(rawSku.toUpperCase())) return;
    const where = `line ${i + 1}`;
    const sku = bySku.get(rawSku.toUpperCase());
    if (!sku) { unmatched.push(`${rawSku} (${where})`); return; }
    const parsed = parseUnitCost(rawCost);
    if (!parsed.ok || parsed.value === null) {
      invalid.push({ source: `${sku} (${where})`, value: rawCost, error: parsed.ok ? 'blank' : parsed.error });
      return;
    }
    candidates.push({ sku, value: parsed.value, source: where });
  });

  return reconcile('unit_cost', candidates, opts, { source: fileName, invalid, unmatched, warnings: [] });
}
