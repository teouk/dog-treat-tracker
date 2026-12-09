import type { CellValue } from './client';
import { addSheet, batchClearValues, updateValues } from './client';
import {
  AUDIT_TAB_NAME, SHEET_FIRST_DATA_ROW, SHEET_LAST_ROW, VALUATION_LAST_ROW, quoteTab,
  type SheetsConfig,
} from './config';
import type { InventoryRecord, MatchResult, SheetLayout, WritePlan } from './match';
import { skuKey } from './match';

/**
 * The Sync_Audit tab: a plain-language report the owner reads inside the
 * bridge spreadsheet itself, rewritten on every full sync. It is the only tab
 * the sync ever clears, and the stock tab can never be named the same (see
 * config.ts).
 */

export type AuditReport = {
  at: Date;
  trigger: string;
  actor: string | null;
  spreadsheetTitle: string;
  tabName: string;
  layout: SheetLayout;
  match: MatchResult;
  plan: WritePlan;
  inventory: InventoryRecord[];
  cellsWritten: number;
};

export function ukTime(d: Date): string {
  return `${new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', dateStyle: 'short', timeStyle: 'medium',
  }).format(d)} (UK)`;
}

const BASIS_LABEL: Record<string, string> = {
  pin: 'pinned row', sku: 'SKU', alias: 'confirmed alias', fnsku: 'FNSKU',
};

/** Rows 4–6 hold the run status, so a failure can overwrite just those. */
const STATUS_ROW = 4;

function statusBlock(at: Date, trigger: string, actor: string | null, status: string): CellValue[][] {
  return [
    ['Last run', ukTime(at)],
    ['Trigger', actor && actor !== trigger ? `${trigger} (${actor})` : trigger],
    ['Status', status],
  ];
}

function section(title: string, header: string[], rows: CellValue[][]): CellValue[][] {
  return [[title], header, ...(rows.length ? rows : [['(none)']]), []];
}

export function buildAuditGrid(r: AuditReport): CellValue[][] {
  const { match, plan, layout } = r;
  const invBySku = new Map(r.inventory.map(i => [skuKey(i.sku), i]));
  const nonExact = match.matched.filter(m => m.by !== 'sku');
  const suggestions = match.unmatched.filter(u => u.suggestion);

  const untouchedRows: CellValue[][] = [
    ...match.untouched.map(u => [u.rowNumber, u.sheetSku, u.reason, u.detail]),
    ...plan.formulaSkipped.map(f => [
      f.rowNumber, f.appSku, 'formula', `${f.column}${f.rowNumber} holds a formula, so it was not overwritten`,
    ]),
  ].sort((a, b) => Number(a[0]) - Number(b[0]));

  const layoutText = [
    `SKU in ${layout.skuColumn}`,
    layout.fnskuColumn ? `FNSKU in ${layout.fnskuColumn}` : 'no FNSKU column',
    layout.productColumn ? `products in ${layout.productColumn}` : 'no product column',
  ].join(', ');

  return [
    ['Glorious stock → Google Sheets sync audit'],
    ['Written by the inventory app on every full sync and rewritten each time — edits here are lost.'],
    [],
    ...statusBlock(r.at, r.trigger, r.actor, 'OK'),
    ['Figures below from', ukTime(r.at)],
    ['Spreadsheet', r.spreadsheetTitle],
    ['Target', `${r.tabName} rows ${SHEET_FIRST_DATA_ROW}–${SHEET_LAST_ROW}; only G (Depot), H (Shopify) and I (Amazon) are written`],
    ['Layout found', layoutText],
    ['Matched rows', match.matched.length],
    ['Rows changed this run', plan.rowsChanged],
    ['Cells written this run', r.cellsWritten],
    ['Unmatched sheet rows', match.unmatched.length],
    ['Suggested aliases', suggestions.length ? `${suggestions.length} — accept with: npm run sheets:aliases -- --apply` : 0],
    ['Unlisted active app SKUs', match.unlisted.length],
    [`Matched rows outside master valuation (${VALUATION_LAST_ROW + 1}–${SHEET_LAST_ROW})`, match.outsideValuation.length],
    ['Rows left untouched', untouchedRows.length],
    [],
    ...section(
      'UNMATCHED SHEET ROWS — left exactly as they are',
      ['Row', 'Sheet SKU', 'FNSKU', 'Product', 'Reason', 'Suggested app SKU'],
      match.unmatched.map(u => [u.rowNumber, u.sheetSku, u.fnsku, u.product, u.reason, u.suggestion ?? '']),
    ),
    ...section(
      'UNLISTED ACTIVE APP SKUs — DEPO + FBA above zero but not in the sheet, so not valued',
      ['App SKU', 'Name', 'DEPO', 'FBA', 'Shopify'],
      match.unlisted.map(i => [i.sku, i.name ?? '', i.shop_stock, i.fba_quantity, i.shopify_quantity]),
    ),
    ...section(
      `MATCHED ROWS OUTSIDE MASTER VALUATION — GLORIOUS!J${VALUATION_LAST_ROW + 1} sums only rows ${SHEET_FIRST_DATA_ROW}–${VALUATION_LAST_ROW}`,
      ['Row', 'App SKU', 'DEPO', 'FBA', 'Units not valued'],
      match.outsideValuation.map(m => {
        const inv = invBySku.get(skuKey(m.appSku));
        const depot = inv?.shop_stock ?? 0;
        const fba = inv?.fba_quantity ?? 0;
        return [m.rowNumber, m.appSku, depot, fba, depot + fba];
      }),
    ),
    ...section(
      'NON-EXACT MATCHES — written, worth a glance',
      ['Row', 'Sheet SKU', 'App SKU', 'Matched by'],
      nonExact.map(m => [m.rowNumber, m.sheetSku, m.appSku, BASIS_LABEL[m.by] ?? m.by]),
    ),
    ...section(
      'ROWS LEFT UNTOUCHED',
      ['Row', 'Sheet SKU', 'Reason', 'Detail'],
      untouchedRows,
    ),
    ...section(
      'FNSKU IN SHEET DIFFERS FROM AMAZON',
      ['Row', 'Sheet SKU', 'Sheet FNSKU', 'Amazon FNSKU'],
      match.fnskuMismatches.map(f => [f.rowNumber, f.sheetSku, f.sheetFnsku, f.appFnsku]),
    ),
  ];
}

function auditRange(ref?: string): string {
  return ref ? `${quoteTab(AUDIT_TAB_NAME)}!${ref}` : quoteTab(AUDIT_TAB_NAME);
}

export async function writeAudit(
  config: SheetsConfig,
  grid: CellValue[][],
  existingTabs: string[],
): Promise<void> {
  if (!existingTabs.includes(AUDIT_TAB_NAME)) await addSheet(config, AUDIT_TAB_NAME);
  await batchClearValues(config, [auditRange()]);
  await updateValues(config, auditRange('A1'), grid);
}

/**
 * Best effort: mark the last run as failed without touching the figures from
 * the last good run below it. Never throws — the failure being reported is
 * what matters, and it is already in the database log.
 */
export async function writeAuditFailure(
  config: SheetsConfig,
  at: Date,
  trigger: string,
  actor: string | null,
  error: string,
): Promise<void> {
  try {
    await updateValues(
      config,
      auditRange(`A${STATUS_ROW}:B${STATUS_ROW + 2}`),
      statusBlock(at, trigger, actor, `FAILED: ${error}`.slice(0, 1000)),
    );
  } catch {
    // The tab may not exist yet, or the failure may be access itself.
  }
}
