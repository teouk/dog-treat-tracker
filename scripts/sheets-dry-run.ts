/**
 * Dry-run the Google Sheets sync against the REAL database and the configured
 * spreadsheet (staging first).
 *
 *   npm run sheets:dry-run              report only — reads, writes nothing
 *   npm run sheets:dry-run -- --apply   run one full sync (G/H/I + Sync_Audit)
 *
 * Reads DATABASE_URL and the GOOGLE_* settings from .env.local (or the
 * environment). No credential is ever printed.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Minimal .env loader — tsx does not read .env.local the way Next.js does. */
async function loadEnvFile(file: string): Promise<void> {
  let text: string;
  try {
    text = await fs.readFile(path.join(process.cwd(), file), 'utf8');
  } catch {
    return;
  }
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

async function main() {
  for (const file of ['.env.local', '.env']) await loadEnvFile(file);
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Put it in .env.local and run this again.');
    process.exit(1);
  }
  const apply = process.argv.includes('--apply');

  // Imported after the env is loaded.
  const { planSheetSync, runFullSheetSync } = await import('../src/lib/sheets/sync');

  const p = await planSheetSync();
  const { layout, match, plan } = p;

  console.log(`Spreadsheet: ${p.spreadsheetTitle}`);
  console.log(`URL:         ${p.spreadsheetUrl}`);
  console.log(`Tab:         ${p.tabName}`);
  console.log(`Layout:      Item=${layout.skuColumn}  FNSKU=${layout.fnskuColumn ?? '—'}  Product=${layout.productColumn ?? '—'}  ` +
    `G="${layout.headers.G}"  H="${layout.headers.H}"  I="${layout.headers.I}"`);

  const by = (b: string) => match.matched.filter(m => m.by === b).length;
  console.log(`\nMatched rows: ${match.matched.length}  (sku ${by('sku')}, pin ${by('pin')}, alias ${by('alias')}, fnsku ${by('fnsku')})`);
  console.log(`Unmatched rows: ${match.unmatched.length}   Untouched rows: ${match.untouched.length}   ` +
    `Unlisted stocked SKUs: ${match.unlisted.length}   Outside valuation: ${match.outsideValuation.length}`);

  if (match.unmatched.length) {
    console.log('\nUnmatched sheet rows (never written):');
    for (const u of match.unmatched) {
      console.log(`  row ${String(u.rowNumber).padStart(3)}  ${u.sheetSku.padEnd(28)} ${u.reason}` +
        (u.suggestion ? `   → suggest ${u.suggestion}` : ''));
    }
  }
  if (match.untouched.length) {
    console.log('\nRows left untouched:');
    for (const u of match.untouched) {
      console.log(`  row ${String(u.rowNumber).padStart(3)}  ${(u.sheetSku || '(no SKU)').padEnd(28)} ${u.reason}: ${u.detail}`);
    }
  }
  if (match.unlisted.length) {
    console.log('\nStocked app SKUs not in the sheet:');
    for (const r of match.unlisted) {
      console.log(`  ${r.sku.padEnd(30)} DEPO ${r.shop_stock}  FBA ${r.fba_quantity}  Shopify ${r.shopify_quantity}`);
    }
  }
  if (match.outsideValuation.length) {
    console.log('\nMatched rows past row 112 (master J113 does not value them):');
    for (const m of match.outsideValuation) console.log(`  row ${m.rowNumber}  ${m.appSku}`);
  }
  if (match.fnskuMismatches.length) {
    console.log('\nFNSKU differs between sheet and app:');
    for (const f of match.fnskuMismatches) {
      console.log(`  row ${f.rowNumber}  ${f.appSku}  sheet ${f.sheetFnsku}  app ${f.appFnsku}`);
    }
  }
  for (const w of match.warnings) console.log(`  ! ${w}`);

  console.log(`\nPlanned changes: ${plan.writes.length} cells in ${plan.rowsChanged} rows`);
  for (const w of plan.writes) {
    const from = w.from === null || w.from === '' ? '(blank)' : JSON.stringify(w.from);
    console.log(`  ${w.range.split('!')[1].padEnd(5)} ${w.appSku.padEnd(30)} ${from} → ${w.to}`);
  }
  for (const f of plan.formulaSkipped) {
    console.log(`  ${(f.column + f.rowNumber).padEnd(5)} ${f.appSku.padEnd(30)} formula — skipped`);
  }

  if (!apply) {
    console.log('\nDry run — nothing was written. Re-run with -- --apply to write.');
    return;
  }

  console.log('\nApplying…');
  const outcome = await runFullSheetSync({ trigger: 'cli', actor: 'sheets:dry-run' });
  console.log(JSON.stringify(outcome, null, 2));
  if (outcome.status === 'failed') process.exit(1);
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
