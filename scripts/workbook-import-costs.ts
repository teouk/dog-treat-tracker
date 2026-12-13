/**
 * Fill each SKU's unit cost (GBP per pack) from the master workbook's
 * Paket_Fiyatı column, or from a CSV of `sku,unit_cost` lines.
 *
 *   npm run workbook:import-costs                          report only
 *   npm run workbook:import-costs -- --apply               write empty costs
 *   npm run workbook:import-costs -- --apply --force       also overwrite ones set in the app
 *   npm run workbook:import-costs -- --csv costs.csv [--apply]
 *
 * The workbook comes from WORKBOOK_DRIVER (local file or OneDrive), as for the
 * other workbook:* commands. A blank or zero price is skipped, not imported.
 *
 * Even a dry run adds the Phase 2 columns to the database if they are not
 * there yet (the same idempotent step every deploy runs); it changes no data.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { flags, loadEnv, printReport } from './meta-import-report';

async function main() {
  await loadEnv();
  const { apply, force, value } = flags();
  const lib = await import('../src/lib/import-meta');
  const csv = value('--csv');
  const r = csv
    ? await lib.importUnitCostsFromCsv(await fs.readFile(path.resolve(csv), 'utf8'), path.basename(csv), { apply, force })
    : await lib.importUnitCostsFromWorkbook({ apply, force, sheetName: value('--sheet') });
  const gbp = (v: number | null) => (v === null ? '—' : `£${v.toFixed(2)}`);
  printReport('Unit cost import', r, gbp);
  process.exit(0);
}
main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
