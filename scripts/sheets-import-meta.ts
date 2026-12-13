/**
 * Fill each SKU's Box No from the bridge sheet's Box No column.
 *
 *   npm run sheets:import-meta                    report only
 *   npm run sheets:import-meta -- --apply         write empty Box Nos
 *   npm run sheets:import-meta -- --apply --force also overwrite ones set in the app
 *
 * Reads the sheet only; nothing is written to it. Rows are matched to SKUs
 * exactly as the stock sync matches them (pinned row, SKU, alias, FNSKU).
 * Needs DATABASE_URL and the GOOGLE_SHEETS_* settings in .env.local.
 *
 * Even a dry run adds the Phase 2 columns to the database if they are not
 * there yet (the same idempotent step every deploy runs); it changes no data.
 */
import { flags, loadEnv, printReport } from './meta-import-report';

async function main() {
  await loadEnv();
  const { apply, force } = flags();
  const { importBoxNumbers } = await import('../src/lib/import-meta');
  const r = await importBoxNumbers({ apply, force });
  printReport('Box No import', r, v => (v === null ? '—' : `#${v}`));
  process.exit(0);
}
main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
