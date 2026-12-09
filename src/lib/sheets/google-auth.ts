import { createSign } from 'node:crypto';
import type { SheetsConfig } from './config';

/**
 * Service-account sign-in for the Google Sheets API, without a Google SDK.
 *
 * The service-account flow is one signed JWT exchanged for an access token,
 * which `node:crypto` does on its own. `googleapis` would bring in a client
 * for every Google API to make two HTTP calls, at a real cost to cold starts.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

export class SheetsAuthError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'SheetsAuthError';
  }
}

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** Build and sign the RS256 assertion Google exchanges for an access token. */
export function buildServiceAccountJwt(
  clientEmail: string,
  privateKey: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): string {
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: clientEmail,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  };
  const unsigned = `${base64url(header)}.${base64url(claims)}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  let signature: string;
  try {
    signature = signer.sign(privateKey).toString('base64url');
  } catch {
    throw new SheetsAuthError(
      'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY could not be used to sign — it is not a valid RSA key',
      0,
    );
  }
  return `${unsigned}.${signature}`;
}

let cached: { email: string; token: string; expiresAt: number } | null = null;
let inFlight: Promise<string> | null = null;

async function requestToken(config: SheetsConfig): Promise<string> {
  const assertion = buildServiceAccountJwt(config.clientEmail, config.privateKey);
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new SheetsAuthError(
      `Could not reach Google to sign in: ${e instanceof Error ? e.message : String(e)}`,
      0,
    );
  }

  const body = (await res.json().catch(() => ({}))) as {
    access_token?: string; expires_in?: number; error?: string; error_description?: string;
  };

  if (!res.ok || !body.access_token) {
    const detail = [body.error, body.error_description].filter(Boolean).join(': ') || `HTTP ${res.status}`;
    throw new SheetsAuthError(
      `Google rejected the service account sign-in (${detail}). Check GOOGLE_SERVICE_ACCOUNT_EMAIL ` +
      'and GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY come from the same, still-active key.',
      res.status,
    );
  }

  const lifetime = (typeof body.expires_in === 'number' ? body.expires_in : 3600) * 1000;
  cached = {
    email: config.clientEmail,
    token: body.access_token,
    // Refresh a minute early so a token never expires mid-request.
    expiresAt: Date.now() + lifetime - 60_000,
  };
  return body.access_token;
}

export async function getGoogleAccessToken(config: SheetsConfig): Promise<string> {
  if (cached && cached.email === config.clientEmail && Date.now() < cached.expiresAt) {
    return cached.token;
  }
  if (inFlight) return inFlight;
  inFlight = requestToken(config).finally(() => { inFlight = null; });
  return inFlight;
}

/** Forget the cached token, e.g. after the API answers 401. */
export function invalidateGoogleAccessToken(): void {
  cached = null;
}
