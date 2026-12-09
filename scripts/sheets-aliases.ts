/**
 * Manage sheet → app SKU aliases and row pins (table sheet_sku_aliases).
 *
 *   npm run sheets:aliases                         list aliases and suggestions
 *   npm run sheets:aliases -- --apply              accept every suggestion shown
 *   npm run sheets:aliases -- --add SHEET=APP      alias a sheet SKU to an app SKU
 *   npm run sheets:aliases -- --pin SKU=ROW        pin a duplicated sheet SKU to one row
 *   npm run sheets:aliases -- --remove SHEET       delete an alias / pin
 *
 * --pin and --apply check the live sheet first. Several flags may be combined.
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

function values(flag: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => {
    if (a === flag && process.argv[i + 1]) out.push(process.argv[i + 1]);
    else if (a.startsWith(`${flag}=`)) out.push(a.slice(flag.length + 1));
  });
  return out;
}

function pair(raw: string, flag: string): [string, string] {
  const i = raw.lastIndexOf('=');
  if (i <= 0 || i === raw.length - 1) {
    console.error(`${flag} expects LEFT=RIGHT, got "${raw}"`);
    process.exit(1);
  }
  return [raw.slice(0, i).trim(), raw.slice(i + 1).trim()];
}

async function main() {
  for (const file of ['.env.local', '.env']) await loadEnvFile(file);
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Put it in .env.local and run this again.');
    process.exit(1);
  }

  const { getDb } = await import('../src/lib/db');
  const { ensureSchema } = await import('../src/lib/migrate');
  const { planSheetSync } = await import('../src/lib/sheets/sync');
  const { skuKey } = await import('../src/lib/sheets/match');
  const { SHEET_FIRST_DATA_ROW, SHEET_LAST_ROW } = await import('../src/lib/sheets/config');

  await ensureSchema();
  const sql = getDb();
  const actor = 'sheets:aliases';

  const adds = values('--add').map(v => pair(v, '--add'));
  const pins = values('--pin').map(v => pair(v, '--pin'));
  const removes = values('--remove');
  const apply = process.argv.includes('--apply');

  for (const sheetSku of removes) {
    const gone = await sql`DELETE FROM sheet_sku_aliases WHERE UPPER(TRIM(sheet_sku)) = ${skuKey(sheetSku)} RETURNING sheet_sku`;
    console.log(gone.length ? `Removed ${sheetSku}` : `No alias for ${sheetSku}`);
  }

  if (adds.length) {
    const appSkus = new Set(((await sql`SELECT sku FROM inventory`) as Array<{ sku: string }>).map(r => skuKey(r.sku)));
    for (const [sheetSku, appSku] of adds) {
      if (!appSkus.has(skuKey(appSku))) {
        console.error(`Not added: ${appSku} is not an app SKU`);
        process.exitCode = 1;
        continue;
      }
      await sql`
        INSERT INTO sheet_sku_aliases (sheet_sku, app_sku, note, created_by)
        VALUES (${sheetSku}, ${appSku}, 'added by hand', ${actor})
        ON CONFLICT (sheet_sku) DO UPDATE SET app_sku = EXCLUDED.app_sku, created_by = EXCLUDED.created_by, created_at = NOW()
      `;
      console.log(`Alias ${sheetSku} → ${appSku}`);
    }
  }

  // Pins and suggestions need the live sheet.
  let plan: Awaited<ReturnType<typeof planSheetSync>> | null = null;
  try {
    plan = await planSheetSync();
  } catch (e) {
    console.error(`Could not read the sheet: ${e instanceof Error ? e.message : e}`);
    if (pins.length || apply) process.exit(1);
  }

  if (pins.length && plan) {
    const { rows } = await readRows();
    for (const [sku, rowText] of pins) {
      const row = Number(rowText);
      if (!Number.isInteger(row) || row < SHEET_FIRST_DATA_ROW || row > SHEET_LAST_ROW) {
        console.error(`Not pinned: row must be ${SHEET_FIRST_DATA_ROW}–${SHEET_LAST_ROW}, got ${rowText}`);
        process.exitCode = 1;
        continue;
      }
      const onRow = rows.get(row) ?? '';
      if (skuKey(onRow) !== skuKey(sku)) {
        console.error(`Not pinned: row ${row} carries "${onRow || '(nothing)'}", not ${sku}`);
        process.exitCode = 1;
        continue;
      }
      const existing = (await sql`SELECT app_sku FROM sheet_sku_aliases WHERE UPPER(TRIM(sheet_sku)) = ${skuKey(sku)}`) as Array<{ app_sku: string }>;
      await sql`
        INSERT INTO sheet_sku_aliases (sheet_sku, app_sku, target_row, note, created_by)
        VALUES (${onRow}, ${existing[0]?.app_sku ?? onRow}, ${row}, 'pinned row for duplicated SKU', ${actor})
        ON CONFLICT (sheet_sku) DO UPDATE SET target_row = EXCLUDED.target_row, created_by = EXCLUDED.created_by, created_at = NOW()
      `;
      console.log(`Pinned ${onRow} to row ${row}`);
    }
  }

  if (plan) {
    const suggestions = plan.match.unmatched.filter(u => u.suggestion);
    if (apply) {
      for (const s of suggestions) {
        await sql`
          INSERT INTO sheet_sku_aliases (sheet_sku, app_sku, note, created_by)
          VALUES (${s.sheetSku}, ${s.suggestion}, 'accepted suggestion', ${actor})
          ON CONFLICT (sheet_sku) DO NOTHING
        `;
        console.log(`Accepted ${s.sheetSku} → ${s.suggestion} (row ${s.rowNumber})`);
      }
    } else if (suggestions.length) {
      console.log('\nSuggestions (accept with -- --apply):');
      for (const s of suggestions) console.log(`  row ${String(s.rowNumber).padStart(3)}  ${s.sheetSku}  →  ${s.suggestion}`);
    } else {
      console.log('\nNo suggestions.');
    }
  }

  const all = (await sql`SELECT sheet_sku, app_sku, target_row, note FROM sheet_sku_aliases ORDER BY sheet_sku`) as
    Array<{ sheet_sku: string; app_sku: string; target_row: number | null; note: string | null }>;
  console.log(`\nAliases (${all.length}):`);
  for (const a of all) {
    console.log(`  ${a.sheet_sku.padEnd(28)} → ${a.app_sku.padEnd(28)} ${a.target_row ? `row ${a.target_row}` : ''}  ${a.note ?? ''}`);
  }

  /** Row number → SKU text, straight from the live stock tab. */
  async function readRows(): Promise<{ rows: Map<number, string> }> {
    const { getSheetsConfig, quoteTab } = await import('../src/lib/sheets/config');
    const { getValues } = await import('../src/lib/sheets/client');
    const { resolveSheetLayout, extractSheetRows } = await import('../src/lib/sheets/match');
    const state = getSheetsConfig();
    if (state.status !== 'ready') throw new Error('Google Sheets sync is not configured');
    const grid = await getValues(state.config, `${quoteTab(state.config.tabName)}!A1:I${SHEET_LAST_ROW}`, 'FORMULA');
    const layout = resolveSheetLayout(grid);
    return { rows: new Map(extractSheetRows(grid, layout).map(r => [r.rowNumber, r.sku])) };
  }
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
