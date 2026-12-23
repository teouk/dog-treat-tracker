/**
 * Configuration for the Google Sheets bridge sync.
 *
 * Everything that differs between the staging copy and the production bridge
 * lives in environment variables, so cutover is a change of
 * GOOGLE_SHEETS_SPREADSHEET_ID and a redeploy — no code changes. See
 * docs/google-sheets-sync.md.
 */
import { createPrivateKey } from 'node:crypto';

/** Last row of the range the master workbook imports (`Glorious_Stok!B1:I120`). */
export const SHEET_LAST_ROW = 120;
export const SHEET_FIRST_DATA_ROW = 2;

/**
 * Last row the master workbook values. `GLORIOUS!J113 = SUM(J2:J112)`, so a
 * product sitting on rows 113–120 is imported but never counted in the stock
 * value. Such rows are still written, and flagged in the audit tab.
 */
export const VALUATION_LAST_ROW = 112;

export const AUDIT_TAB_NAME = 'Sync_Audit';
export const DEFAULT_TAB_NAME = 'Glorious_Stok';

/**
 * The only two columns the sync may ever write. H (Shopify) is left alone:
 * those packs are made up from bulk to order, so the figure is not stock. Fixed by the master
 * workbook's IMPORTRANGE and its `(Depot + Amazon) × price` formula, so they
 * are constants rather than configuration — and their headers are verified on
 * every read before anything is written.
 */
export const STOCK_COLUMNS = {
  depot: 'G',
  amazon: 'I',
} as const;
export type StockField = keyof typeof STOCK_COLUMNS;
export type StockColumn = (typeof STOCK_COLUMNS)[StockField];

/** Columns searched, by header, for the SKU / FNSKU / product name. */
export const IDENTITY_COLUMNS = ['B', 'C', 'D', 'E', 'F'] as const;

export type SheetsConfig = {
  spreadsheetId: string;
  tabName: string;
  clientEmail: string;
  privateKey: string;
};

export type SheetsConfigState =
  /** The feature flag is not on. Nothing is queued, scheduled or logged. */
  | { status: 'off'; reason: string }
  /**
   * The flag is on but the settings are unusable. Sync attempts still run and
   * fail loudly into the log, so the UI shows a red badge rather than staying
   * quietly green.
   */
  | { status: 'misconfigured'; error: string; spreadsheetId: string | null; tabName: string }
  | { status: 'ready'; config: SheetsConfig };

export class SheetsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetsConfigError';
  }
}

/**
 * Turn a pasted private key into PEM.
 *
 * Vercel stores the key exactly as typed, and pasting mangles it in many
 * ways: the `\n` escapes from the JSON key file arrive as literal characters
 * (sometimes double-escaped), newlines become spaces, the whole
 * `"private_key": "…",` line or the whole JSON file gets pasted, or quotes and
 * a trailing comma come along. So rather than trusting the layout, find the
 * BEGIN/END markers, keep only the base64 between them and rebuild the PEM.
 * Node then parses it, so a key that is genuinely damaged is caught here.
 *
 * Error messages describe the shape of what was found, never its content.
 */
export function normalizePrivateKey(raw: string): string {
  let key = raw.trim();

  // The whole JSON key file.
  if (key.startsWith('{')) {
    try {
      const parsed = JSON.parse(key) as { private_key?: unknown };
      if (typeof parsed.private_key === 'string') key = parsed.private_key;
    } catch {
      // Not valid JSON; the marker search below still works on the raw text.
    }
  }

  // Literal escapes, including double-escaped ones, become real newlines.
  key = key.replace(/\\+r\\+n|\\+n|\\+r/g, '\n');

  const begin = /-----BEGIN ((?:RSA )?PRIVATE KEY)-----/.exec(key);
  const end = begin ? /-----END ((?:RSA )?PRIVATE KEY)-----/.exec(key.slice(begin.index)) : null;

  if (!begin || !end) {
    const looksEncrypted = /ENCRYPTED PRIVATE KEY/.test(key);
    throw new SheetsConfigError(
      'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY is not a PEM private key ' +
      `(${key.length} characters; BEGIN line ${begin ? 'found' : 'missing'}, ` +
      `END line ${end ? 'found' : 'missing'}${looksEncrypted ? '; the key is password-protected' : ''}). ` +
      'Paste the "private_key" value from the service account JSON file, including the ' +
      '-----BEGIN PRIVATE KEY----- and -----END PRIVATE KEY----- lines.'
    );
  }

  const label = begin[1];
  const bodyStart = begin.index + begin[0].length;
  const bodyEnd = begin.index + end.index;
  const body = key.slice(bodyStart, bodyEnd).replace(/[^A-Za-z0-9+/=]/g, '');
  if (body.length < 100) {
    throw new SheetsConfigError(
      `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY has BEGIN/END lines but only ${body.length} key characters ` +
      'between them — the key looks cut short. Paste the complete "private_key" value.'
    );
  }

  const lines = body.match(/.{1,64}/g) ?? [];
  const pem = `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;

  try {
    createPrivateKey(pem);
  } catch {
    throw new SheetsConfigError(
      `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY has BEGIN/END lines and ${body.length} key characters, ` +
      'but it is not a valid key — part of it may be missing or altered. Paste the "private_key" ' +
      'value from a fresh JSON key file.'
    );
  }
  return pem;
}

function flagOn(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

export function getSheetsConfig(env: NodeJS.ProcessEnv = process.env): SheetsConfigState {
  if (!flagOn(env.GOOGLE_SHEETS_SYNC_ENABLED)) {
    return { status: 'off', reason: 'GOOGLE_SHEETS_SYNC_ENABLED is not true' };
  }

  const spreadsheetId = env.GOOGLE_SHEETS_SPREADSHEET_ID?.trim() || null;
  const tabName = env.GOOGLE_SHEETS_TAB_NAME?.trim() || DEFAULT_TAB_NAME;
  const clientEmail = env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim() || '';
  const rawKey = env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY || '';

  const missing = [
    !spreadsheetId && 'GOOGLE_SHEETS_SPREADSHEET_ID',
    !clientEmail && 'GOOGLE_SERVICE_ACCOUNT_EMAIL',
    !rawKey.trim() && 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY',
  ].filter(Boolean);

  const fail = (error: string): SheetsConfigState => ({
    status: 'misconfigured', error, spreadsheetId, tabName,
  });

  if (missing.length) return fail(`Missing ${missing.join(', ')}`);
  if (!/^[A-Za-z0-9_-]{20,}$/.test(spreadsheetId!)) {
    return fail('GOOGLE_SHEETS_SPREADSHEET_ID should be the long ID from the sheet URL, not the URL itself');
  }
  if (tabName.toLowerCase() === AUDIT_TAB_NAME.toLowerCase()) {
    return fail(`GOOGLE_SHEETS_TAB_NAME cannot be the audit tab "${AUDIT_TAB_NAME}"`);
  }
  if (!clientEmail.includes('@')) {
    return fail('GOOGLE_SERVICE_ACCOUNT_EMAIL should be the client_email from the key file');
  }

  let privateKey: string;
  try {
    privateKey = normalizePrivateKey(rawKey);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }

  return { status: 'ready', config: { spreadsheetId: spreadsheetId!, tabName, clientEmail, privateKey } };
}

export function spreadsheetUrl(spreadsheetId: string): string {
  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`;
}

/** A1 sheet prefix, quoted so names with spaces or punctuation are safe. */
export function quoteTab(tabName: string): string {
  return `'${tabName.replace(/'/g, "''")}'`;
}
