import type { SheetsConfig } from './config';
import { getGoogleAccessToken, invalidateGoogleAccessToken } from './google-auth';

/**
 * A minimal Google Sheets v4 REST client: just the calls the bridge sync
 * makes. It holds no knowledge of which ranges are safe to write; that is
 * enforced by the callers in sync.ts and audit.ts before a request is built.
 */

const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 4;

export type CellValue = string | number | boolean | null;

export class SheetsApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'SheetsApiError';
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function retryDelay(res: Response | null, attempt: number): number {
  const header = res?.headers.get('retry-after');
  const seconds = header ? Number(header) : NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 20_000);
  return 1000 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
}

/** Turn Google's error body into a sentence the owner can act on. */
function explain(status: number, message: string, config: SheetsConfig): string {
  if (status === 403 && /protected/i.test(message)) {
    return `Google refused to edit a protected cell: ${message}`;
  }
  if (status === 403) {
    return `The service account ${config.clientEmail} cannot edit this spreadsheet. ` +
      'Share it with that address as Editor. ' + `(${message})`;
  }
  if (status === 404) {
    return 'Spreadsheet not found — check GOOGLE_SHEETS_SPREADSHEET_ID. ' + `(${message})`;
  }
  return `Google Sheets error ${status}: ${message}`;
}

async function call<T>(
  config: SheetsConfig,
  path: string,
  init: { method: 'GET' | 'POST' | 'PUT'; body?: unknown },
): Promise<T> {
  let reauthenticated = false;

  for (let attempt = 1; ; attempt++) {
    const token = await getGoogleAccessToken(config);
    let res: Response | null = null;
    let networkError: unknown = null;

    try {
      res = await fetch(`${API}/${encodeURIComponent(config.spreadsheetId)}${path}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      networkError = e;
    }

    if (res?.ok) return (await res.json()) as T;

    if (res?.status === 401 && !reauthenticated) {
      invalidateGoogleAccessToken();
      reauthenticated = true;
      continue;
    }

    const retryable = !res || res.status === 429 || res.status >= 500;
    if (retryable && attempt < MAX_ATTEMPTS) {
      await sleep(retryDelay(res, attempt));
      continue;
    }

    if (!res) {
      const detail = networkError instanceof Error ? networkError.message : String(networkError);
      throw new SheetsApiError(`Could not reach Google Sheets: ${detail}`, 0);
    }

    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    const message = body.error?.message || res.statusText || 'unknown error';
    throw new SheetsApiError(explain(res.status, message, config), res.status);
  }
}

export type SpreadsheetMeta = { title: string; tabs: string[] };

export async function getSpreadsheetMeta(config: SheetsConfig): Promise<SpreadsheetMeta> {
  const data = await call<{
    properties?: { title?: string };
    sheets?: Array<{ properties?: { title?: string } }>;
  }>(config, '?fields=properties.title,sheets.properties.title', { method: 'GET' });
  return {
    title: data.properties?.title ?? '',
    tabs: (data.sheets ?? []).map(s => s.properties?.title ?? '').filter(Boolean),
  };
}

export async function getValues(
  config: SheetsConfig,
  range: string,
  render: 'FORMULA' | 'UNFORMATTED_VALUE' = 'FORMULA',
): Promise<CellValue[][]> {
  const data = await call<{ values?: CellValue[][] }>(
    config,
    `/values/${encodeURIComponent(range)}?majorDimension=ROWS&valueRenderOption=${render}`,
    { method: 'GET' },
  );
  return data.values ?? [];
}

/** One request, many ranges. `RAW` so a number is stored as a number. */
export async function batchUpdateValues(
  config: SheetsConfig,
  data: Array<{ range: string; values: CellValue[][] }>,
): Promise<number> {
  if (data.length === 0) return 0;
  const result = await call<{ totalUpdatedCells?: number }>(config, '/values:batchUpdate', {
    method: 'POST',
    body: { valueInputOption: 'RAW', data },
  });
  return result.totalUpdatedCells ?? 0;
}

export async function batchClearValues(config: SheetsConfig, ranges: string[]): Promise<void> {
  if (ranges.length === 0) return;
  await call(config, '/values:batchClear', { method: 'POST', body: { ranges } });
}

export async function updateValues(
  config: SheetsConfig,
  range: string,
  values: CellValue[][],
): Promise<void> {
  await call(config, `/values/${encodeURIComponent(range)}?valueInputOption=RAW`, {
    method: 'PUT',
    body: { range, majorDimension: 'ROWS', values },
  });
}

export async function addSheet(config: SheetsConfig, title: string): Promise<void> {
  await call(config, ':batchUpdate', {
    method: 'POST',
    body: { requests: [{ addSheet: { properties: { title } } }] },
  });
}
