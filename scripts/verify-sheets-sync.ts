/**
 * Offline checks for the Google Sheets sync — no network, no database.
 *
 *   npm run verify:sheets
 *
 * Covers the parts that decide WHAT gets written: key handling, the header
 * check, SKU matching (pins, duplicates, aliases, FNSKU), the diff, the
 * last-line write guard, the lease wait loop and the Sync_Audit content.
 */
import { generateKeyPairSync, createVerify } from 'node:crypto';

import { getSheetsConfig, normalizePrivateKey, SheetsConfigError } from '../src/lib/sheets/config';
import { buildServiceAccountJwt } from '../src/lib/sheets/google-auth';
import {
  resolveSheetLayout, extractSheetRows, matchSheet, planStockWrites, assertSafeStockWrites,
  readQuantity, SheetLayoutError, UnsafeWriteError,
  type InventoryRecord, type SkuAlias, type CellWrite,
} from '../src/lib/sheets/match';
import { waitForLease } from '../src/lib/sheets/queue';
import { buildAuditGrid } from '../src/lib/sheets/audit';
import type { CellValue } from '../src/lib/sheets/client';

let failures = 0;
function check(label: string, condition: boolean, detail = '') {
  const mark = condition ? '  ok  ' : ' FAIL ';
  if (!condition) failures++;
  console.log(`[${mark}] ${label}${detail ? ` — ${detail}` : ''}`);
}
function heading(text: string) {
  console.log(`\n${'─'.repeat(74)}\n${text}\n${'─'.repeat(74)}`);
}
function throws(fn: () => unknown, type?: new (...a: never[]) => Error): boolean {
  try { fn(); return false; } catch (e) { return type ? e instanceof type : true; }
}

const TAB = 'Glorious_Stok';

/** Bridge layout as in the local copy: A, Box_No, FNSKU, Item, Products, Bag, G, H, I. */
const HEADER_LOCAL: CellValue[] = ['', 'Box_No', 'FNSKU', 'Item', 'Products', 'Bag', 'Depot On Hand', 'Shopify Qty', 'Amazon_Qty_UK'];
/** Layout from the spec: Products in C, FNSKU in D, Item in E. */
const HEADER_SPEC: CellValue[] = ['', 'Box_No', 'Products', 'FNSKU', 'Item', 'Bag', 'Depot On Hand', 'Shopify Qty', 'Amazon_Qty_UK'];

type RowSpec = { row: number; sku: string; fnsku?: string; product?: string; g?: CellValue; h?: CellValue; i?: CellValue };

function grid(header: CellValue[], specs: RowSpec[], order: 'local' | 'spec' = 'local'): CellValue[][] {
  const out: CellValue[][] = [header];
  for (let r = 2; r <= 120; r++) out.push([]);
  for (const s of specs) {
    const line: CellValue[] = order === 'local'
      ? [null, null, s.fnsku ?? '', s.sku, s.product ?? '', null, s.g ?? null, s.h ?? null, s.i ?? null]
      : [null, null, s.product ?? '', s.fnsku ?? '', s.sku, null, s.g ?? null, s.h ?? null, s.i ?? null];
    out[s.row - 1] = line;
  }
  return out;
}

function inv(sku: string, depo: number, _shopify: number, fba: number, fnsku: string | null = null): InventoryRecord {
  return { sku, fnsku, name: sku, shop_stock: depo, fba_quantity: fba };
}

async function main() {
  // ── 1. Config and credentials ───────────────────────────────────────────
  heading('1. Config and service-account key');

  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const escaped = privateKey.trim().replace(/\n/g, '\\n');

  check('escaped \\n key is turned into PEM', normalizePrivateKey(escaped) === privateKey.trim() + '\n');
  check('quoted key is accepted', normalizePrivateKey(`"${escaped}"`) === privateKey.trim() + '\n');
  check('whole JSON key file is accepted',
    normalizePrivateKey(JSON.stringify({ type: 'service_account', private_key: privateKey })) === privateKey.trim() + '\n');
  check('garbage key is rejected', throws(() => normalizePrivateKey('not-a-key'), SheetsConfigError));
  const pem = privateKey.trim() + '\n';
  const sameKey = (raw: string) => { try { return normalizePrivateKey(raw) === pem; } catch { return false; } };
  check('real newlines are accepted', sameKey(privateKey));
  check('double-escaped \\\\n is accepted', sameKey(privateKey.trim().replace(/\n/g, '\\\\n')));
  check('newlines flattened to spaces are accepted', sameKey(privateKey.trim().replace(/\n/g, ' ')));
  check('newlines removed entirely are accepted', sameKey(privateKey.trim().replace(/\n/g, '')));
  check('the whole "private_key": "…", line is accepted', sameKey(`"private_key": "${escaped}",`));
  check('\\r\\n escapes are accepted', sameKey(privateKey.trim().replace(/\n/g, '\\r\\n')));
  const truncated = escaped.slice(0, Math.floor(escaped.length / 2)) + '\\n-----END PRIVATE KEY-----';
  check('a truncated key is rejected', throws(() => normalizePrivateKey(truncated), SheetsConfigError));
  let leaked = false;
  try { normalizePrivateKey(escaped.replace('-----END PRIVATE KEY-----', '')); }
  catch (e) { leaked = e instanceof Error && e.message.includes(escaped.slice(40, 70)); }
  check('error messages never include key material', !leaked);

  const baseEnv = {
    GOOGLE_SHEETS_SYNC_ENABLED: 'true',
    GOOGLE_SHEETS_SPREADSHEET_ID: '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
    GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sync@example.iam.gserviceaccount.com',
    GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: escaped,
  } as unknown as NodeJS.ProcessEnv;
  check('flag off → off', getSheetsConfig({ ...baseEnv, GOOGLE_SHEETS_SYNC_ENABLED: 'false' }).status === 'off');
  const ready = getSheetsConfig(baseEnv);
  check('complete env → ready with default tab',
    ready.status === 'ready' && ready.config.tabName === TAB);
  check('missing email → misconfigured',
    getSheetsConfig({ ...baseEnv, GOOGLE_SERVICE_ACCOUNT_EMAIL: '' }).status === 'misconfigured');
  check('URL pasted as ID → misconfigured',
    getSheetsConfig({ ...baseEnv, GOOGLE_SHEETS_SPREADSHEET_ID: 'https://docs.google.com/spreadsheets/d/x' }).status === 'misconfigured');
  check('stock tab named Sync_Audit → misconfigured',
    getSheetsConfig({ ...baseEnv, GOOGLE_SHEETS_TAB_NAME: 'Sync_Audit' }).status === 'misconfigured');

  const jwt = buildServiceAccountJwt('sync@example.iam.gserviceaccount.com', normalizePrivateKey(escaped), 1_700_000_000);
  const [h, c, sig] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${h}.${c}`);
  check('JWT signature verifies with the public key', verifier.verify(publicKey, Buffer.from(sig, 'base64url')));
  check('JWT claims: spreadsheets scope, Google audience, 1h expiry',
    claims.scope === 'https://www.googleapis.com/auth/spreadsheets' &&
    claims.aud === 'https://oauth2.googleapis.com/token' &&
    claims.exp - claims.iat === 3600);

  // ── 2. Header check ─────────────────────────────────────────────────────
  heading('2. Header check');

  const local = resolveSheetLayout(grid(HEADER_LOCAL, []));
  check('local-copy order: Item in D, FNSKU in C', local.skuColumn === 'D' && local.fnskuColumn === 'C',
    `sku=${local.skuColumn} fnsku=${local.fnskuColumn} product=${local.productColumn}`);
  const spec = resolveSheetLayout(grid(HEADER_SPEC, [], 'spec'));
  check('spec order: Item in E, FNSKU in D', spec.skuColumn === 'E' && spec.fnskuColumn === 'D',
    `sku=${spec.skuColumn} fnsku=${spec.fnskuColumn} product=${spec.productColumn}`);

  const swapped = [...HEADER_LOCAL];
  [swapped[6], swapped[8]] = [swapped[8], swapped[6]];
  check('G and I swapped → refused', throws(() => resolveSheetLayout(grid(swapped, [])), SheetLayoutError));
  const renamed = [...HEADER_LOCAL];
  renamed[6] = 'Stock';
  check('G1 renamed → refused', throws(() => resolveSheetLayout(grid(renamed, [])), SheetLayoutError));
  const noSku = [...HEADER_LOCAL];
  noSku[3] = 'Something';
  check('no Item header → refused', throws(() => resolveSheetLayout(grid(noSku, [])), SheetLayoutError));

  // ── 3. Matching ─────────────────────────────────────────────────────────
  heading('3. Matching');

  const inventory: InventoryRecord[] = [
    inv('GLS-A', 5, 2, 10, 'X00A'),
    inv('GLS-B', 0, 0, 0),
    inv('GLS-DUP', 7, 1, 3),
    inv('GLS-PIN', 0, 0, 0),
    inv('GLS-FN', 4, 0, 4, 'X00FN'),
    inv('GLS-15CM-BP5', 3, 0, 0),
    inv('GLS-ALIASED', 9, 0, 0),
    inv('GLS-STALE', 2, 0, 0),
    inv('GLS-LATE', 6, 0, 1),
    inv('GLS-MISSING', 0, 0, 57),
    inv('GLS-NOSTOCK', 0, 3, 0),
    inv('GLS-FNX', 1, 0, 0, 'X00REAL'),
  ];
  const aliases: SkuAlias[] = [
    { sheet_sku: 'GLS-PIN', app_sku: 'GLS-PIN', target_row: 9 },
    { sheet_sku: 'OLD-NAME', app_sku: 'GLS-ALIASED', target_row: null },
    { sheet_sku: 'GLS-STALE', app_sku: 'GLS-STALE', target_row: 30 },
  ];
  const rows: RowSpec[] = [
    { row: 2, sku: ' gls-a ', fnsku: 'X00A', g: 5, h: '2', i: null },     // exact (case/space), H text, I blank
    { row: 3, sku: 'GLS-B', g: null, h: null, i: null },                   // all blank = 0, no change
    { row: 4, sku: 'GLS-DUP', g: 7 },                                      // dup, holds stock → live
    { row: 5, sku: 'GLS-DUP', g: 0 },                                      // dup, empty twin
    { row: 8, sku: 'GLS-PIN', g: 0 },                                      // pinned elsewhere
    { row: 9, sku: 'GLS-PIN', g: 0 },                                      // pinned row (stock 0, still live)
    { row: 10, sku: 'FBA-ONLY-NAME', fnsku: 'X00FN', g: 1 },               // FNSKU match
    { row: 11, sku: 'GLS-15CM-BP-5' },                                     // loose suggestion
    { row: 12, sku: 'OLD-NAME', g: 9 },                                    // alias
    { row: 13, sku: 'GLS-STALE', g: 2 },                                   // stale pin
    { row: 14, sku: '', product: 'Mystery bag', g: 4 },                    // no SKU
    { row: 15, sku: 'TOTALLY-UNKNOWN' },                                   // unmatched, no suggestion
    { row: 16, sku: 'GLS-FNX', fnsku: 'X00OTHER', g: '=1+1' },              // fnsku mismatch, formula in G
    { row: 17, sku: 'GLS-A2', fnsku: 'X00A' },                             // FNSKU of GLS-A → ambiguous (GLS-A already sku-matched)
    { row: 115, sku: 'GLS-LATE', g: 'six' },                               // outside valuation, text quantity
  ];
  const g = grid(HEADER_LOCAL, rows);
  const layout = resolveSheetLayout(g);
  const sheetRows = extractSheetRows(g, layout);
  const m = matchSheet(sheetRows, inventory, aliases);
  const matchedAt = (row: number) => m.matched.find(x => x.rowNumber === row);
  const untouchedAt = (row: number) => m.untouched.filter(x => x.rowNumber === row).map(x => x.reason);

  check('row 2 matches GLS-A exactly despite case and spaces', matchedAt(2)?.appSku === 'GLS-A' && matchedAt(2)?.by === 'sku');
  check('row 4 (duplicate holding stock) is written', matchedAt(4)?.appSku === 'GLS-DUP');
  check('row 5 (empty twin) is left untouched as duplicate', untouchedAt(5).includes('duplicate'));
  check('row 9 pinned → matched by pin', matchedAt(9)?.by === 'pin');
  check('row 8 (twin of pinned row) is untouched', untouchedAt(8).includes('duplicate') && !matchedAt(8));
  check('row 10 matches by unique FNSKU', matchedAt(10)?.appSku === 'GLS-FN' && matchedAt(10)?.by === 'fnsku');
  const r11 = m.unmatched.find(u => u.rowNumber === 11);
  check('row 11 punctuation typo → unmatched with suggestion, never written',
    !matchedAt(11) && r11?.suggestion === 'GLS-15CM-BP5');
  check('row 12 matches through alias', matchedAt(12)?.appSku === 'GLS-ALIASED' && matchedAt(12)?.by === 'alias');
  check('row 13 stale pin → untouched', untouchedAt(13).includes('stale-pin') && !matchedAt(13));
  check('row 14 (no SKU) → untouched', untouchedAt(14).includes('no-sku'));
  const r15 = m.unmatched.find(u => u.rowNumber === 15);
  check('row 15 unknown → unmatched, no suggestion', !!r15 && r15.suggestion === null);
  check('row 16 FNSKU disagreement reported', m.fnskuMismatches.some(x => x.rowNumber === 16));
  check('row 17 second row for GLS-A (by FNSKU) loses to the SKU match', untouchedAt(17).includes('ambiguous') && !matchedAt(17));
  check('row 115 is listed outside master valuation', m.outsideValuation.some(x => x.rowNumber === 115));
  check('stocked GLS-MISSING is unlisted; GLS-NOSTOCK (Shopify only) is not',
    m.unlisted.some(r => r.sku === 'GLS-MISSING') && !m.unlisted.some(r => r.sku === 'GLS-NOSTOCK'));
  check('the stale-pinned SKU is not double-reported as unlisted', !m.unlisted.some(r => r.sku === 'GLS-STALE'));

  // Pin keeps working when the pinned row sells down to 0 while its twin has stock.
  const pinOnly = matchSheet(
    extractSheetRows(grid(HEADER_LOCAL, [{ row: 20, sku: 'GLS-P', g: 0 }, { row: 21, sku: 'GLS-P', g: 6 }]), layout),
    [inv('GLS-P', 0, 0, 0)],
    [{ sheet_sku: 'GLS-P', app_sku: 'GLS-P', target_row: 20 }],
  );
  check('pinned row stays authoritative even at 0 while twin has stock',
    pinOnly.matched.length === 1 && pinOnly.matched[0].rowNumber === 20);

  // A loose suggestion is withdrawn when FNSKUs disagree.
  const conflict = matchSheet(
    extractSheetRows(grid(HEADER_LOCAL, [{ row: 2, sku: 'GLS--Y09', fnsku: 'X00NOPE' }]), layout),
    [inv('GLS-Y09', 1, 0, 0, 'X00YES')], [],
  );
  check('loose suggestion with conflicting FNSKU is withheld', conflict.unmatched[0]?.suggestion === null);

  // ── 4. Diff ─────────────────────────────────────────────────────────────
  heading('4. Diff');

  check('blank reads as 0', readQuantity(null) === 0 && readQuantity('') === 0);
  check('numeric text reads as a number', readQuantity(' 12 ') === 12);
  check('non-numeric text reads as null', readQuantity('six') === null);

  const plan = planStockWrites(sheetRows, m.matched, inventory, TAB);
  const at = (ref: string) => plan.writes.find(w => w.range === `'${TAB}'!${ref}`);
  check('row 2: G=5, H="2" equal → no writes; I blank vs 10 → write', !at('G2') && !at('H2') && at('I2')?.to === 10);
  check('row 3: all blank and app all 0 → nothing', !plan.writes.some(w => w.rowNumber === 3));
  check('row 16: formula in G is skipped and reported',
    !at('G16') && plan.formulaSkipped.some(f => f.rowNumber === 16 && f.column === 'G'));
  check('row 115: "six" corrected to 6', at('G115')?.to === 6);
  check('every write is in G or I, never H', plan.writes.every(w => /!'?[GI]\d+$/.test(w.range)));
  check('only matched rows are written', plan.writes.every(w => m.matched.some(x => x.rowNumber === w.rowNumber)));
  console.log(`        ${plan.writes.length} cells in ${plan.rowsChanged} rows: ${plan.writes.map(w => w.range.split('!')[1]).join(' ')}`);

  // ── 5. Write guard ──────────────────────────────────────────────────────
  heading('5. Write guard');

  const matchedSet = new Set(m.matched.map(x => x.rowNumber));
  check('the real plan passes the guard', !throws(() => assertSafeStockWrites(plan.writes, TAB, matchedSet)));
  const w = (range: string, rowNumber: number, column: 'G' | 'I', to = 1): CellWrite =>
    ({ range, rowNumber, column, field: 'depot', appSku: 'GLS-A', from: null, to });
  const rejects = (label: string, writes: CellWrite[]) =>
    check(label, throws(() => assertSafeStockWrites(writes, TAB, new Set([...matchedSet, 1, 121])), UnsafeWriteError));
  rejects('column F is rejected', [w(`'${TAB}'!F2`, 2, 'G')]);
  rejects('column H (Shopify) is rejected', [w(`'${TAB}'!H2`, 2, 'G')]);
  rejects('column J is rejected', [w(`'${TAB}'!J2`, 2, 'G')]);
  rejects('a range is rejected', [w(`'${TAB}'!G2:G3`, 2, 'G')]);
  rejects('row 1 (headers) is rejected', [w(`'${TAB}'!G1`, 1, 'G')]);
  rejects('row 121 is rejected', [w(`'${TAB}'!G121`, 121, 'G')]);
  rejects('another tab is rejected', [w(`'Other'!G2`, 2, 'G')]);
  rejects('a fractional value is rejected', [w(`'${TAB}'!G2`, 2, 'G', 1.5)]);
  rejects('the same cell twice is rejected', [w(`'${TAB}'!G2`, 2, 'G'), w(`'${TAB}'!G2`, 2, 'G')]);
  rejects('range/row disagreement is rejected', [w(`'${TAB}'!G2`, 4, 'G')]);
  check('an unmatched row is rejected',
    throws(() => assertSafeStockWrites([w(`'${TAB}'!G15`, 15, 'G')], TAB, matchedSet), UnsafeWriteError));

  // ── 6. Lease wait ───────────────────────────────────────────────────────
  heading('6. Lease wait');

  let clock = 0;
  const fake = { sleep: async (ms: number) => { clock += ms; }, now: () => clock, pollMs: 1000, timeoutMs: 22_000 };

  check('claims at once when the lease is free',
    (await waitForLease({ ...fake, tryClaim: async () => true, shouldAbandon: async () => false })) === 'claimed');

  clock = 0;
  let polls = 0;
  const abandoned = await waitForLease({
    ...fake,
    tryClaim: async () => false,
    shouldAbandon: async () => ++polls >= 3, // holder drains the queue during our third look
  });
  check('exits as soon as the queue is empty, long before the timeout',
    abandoned === 'abandoned' && clock <= 2000, `after ${clock} ms`);

  clock = 0;
  check('times out when the lease never frees and work remains',
    (await waitForLease({ ...fake, tryClaim: async () => false, shouldAbandon: async () => false })) === 'timeout');

  // ── 7. Sync_Audit ───────────────────────────────────────────────────────
  heading('7. Sync_Audit content');

  const audit = buildAuditGrid({
    at: new Date('2026-12-09T08:00:05Z'),
    trigger: 'cron',
    actor: 'cron',
    spreadsheetTitle: 'Glorious Bridge — STAGING',
    tabName: TAB,
    layout,
    match: m,
    plan,
    inventory,
    cellsWritten: plan.writes.length,
  });
  const text = audit.map(r => r.map(v => (v === null || v === undefined ? '' : String(v))).join(' | ')).join('\n');
  check('status block on rows 4–6', audit[3]?.[0] === 'Last run' && audit[4]?.[0] === 'Trigger' && audit[5]?.[0] === 'Status');
  check('UK time shown', text.includes('08:00:05') && text.includes('(UK)'));
  check('lists the unmatched row with its suggestion', text.includes('GLS-15CM-BP-5') && text.includes('GLS-15CM-BP5'));
  check('lists the unlisted stocked SKU', text.includes('GLS-MISSING'));
  check('lists the row outside master valuation', /115/.test(text) && text.includes('GLS-LATE'));
  check('lists the stale pin and the formula cell', text.includes('GLS-STALE') && /G16|formula/i.test(text));
  check('every cell is a primitive (Sheets-safe)',
    audit.every(r => r.every(v => v === null || ['string', 'number', 'boolean'].includes(typeof v))));

  console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) FAILED.`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
