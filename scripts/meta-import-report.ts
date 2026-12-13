/**
 * Shared by sheets:import-meta and workbook:import-costs: load .env.local the
 * way Next.js would, and print an import report. No credential is printed.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { MetaImportResult } from '../src/lib/import-meta';

export async function loadEnv(): Promise<void> {
  for (const file of ['.env.local', '.env']) {
    let text: string;
    try { text = await fs.readFile(path.join(process.cwd(), file), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is not set. Put it in .env.local and run this again.');
    process.exit(1);
  }
}

export function flags() {
  const argv = process.argv.slice(2);
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return { apply: argv.includes('--apply'), force: argv.includes('--force'), value };
}

export function printReport<T>(title: string, r: MetaImportResult<T>, show: (v: T | null) => string): void {
  const line = '─'.repeat(78);
  const verb = r.apply ? 'updated' : 'would update';
  console.log(`\n${line}`);
  console.log(`${title} — ${r.apply ? 'APPLIED, database written' : 'DRY RUN, database not touched'}${r.force ? ' (--force)' : ''}`);
  console.log(`source: ${r.source}`);
  console.log(line);
  console.log(`\n  rows with a value, matched to a SKU   ${r.considered}`);
  console.log(`  already the same in the app          ${r.unchanged}`);
  console.log(`  ${verb.padEnd(37)}${r.changes.length}`);
  console.log(`  set differently in the app, kept     ${r.kept.length}${r.kept.length && !r.force ? '  (--force overwrites)' : ''}`);
  console.log(`  unreadable values                    ${r.invalid.length}`);
  console.log(`  values with no matching SKU          ${r.unmatched.length}`);

  const table = (rows: typeof r.changes, heading: string) => {
    if (!rows.length) return;
    console.log(`\n  ${heading}`);
    console.log(`  ${'SKU'.padEnd(24)}${'app now'.padEnd(14)}${'source'.padEnd(14)}from`);
    for (const c of rows.slice(0, 40)) {
      console.log(`  ${c.sku.padEnd(24)}${show(c.from).padEnd(14)}${show(c.to).padEnd(14)}${c.source}`);
    }
    if (rows.length > 40) console.log(`  … and ${rows.length - 40} more`);
  };
  table(r.changes, r.apply ? 'Written:' : 'Would write:');
  table(r.kept, 'Kept (already set in the app):');

  if (r.invalid.length) {
    console.log('\n  Unreadable:');
    for (const i of r.invalid.slice(0, 20)) console.log(`    ${i.source}: "${i.value}" — ${i.error}`);
  }
  if (r.unmatched.length) console.log(`\n  No matching SKU: ${r.unmatched.slice(0, 15).join(', ')}${r.unmatched.length > 15 ? ', …' : ''}`);
  if (r.warnings.length) {
    console.log('\n  Warnings:');
    for (const w of r.warnings) console.log(`    - ${w}`);
  }
  if (!r.apply && r.changes.length) console.log('\n  Run again with --apply to write these.');
  console.log(`\n${line}\n`);
}
