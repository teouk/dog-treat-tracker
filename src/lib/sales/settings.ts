import { getDb } from '@/lib/db';
import { secureNonce } from '@/lib/security';

export async function readSettings<K extends string>(...keys: K[]): Promise<Partial<Record<K, string>>> {
  const sql = getDb();
  const rows = await sql`SELECT key, value FROM settings WHERE key = ANY(${keys})` as Array<{ key: K; value: string }>;
  return Object.fromEntries(rows.map(r => [r.key, r.value])) as Partial<Record<K, string>>;
}

/** Written together, so a token and its expiry can never disagree. */
export async function writeSettings(values: Record<string, string>): Promise<void> {
  const sql = getDb();
  await sql`
    INSERT INTO settings (key, value)
    SELECT * FROM unnest(${Object.keys(values)}::text[], ${Object.values(values)}::text[])
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
  `;
}

const STATE_MINUTES = 10;

/** Remember that we started a connection, with an optional PKCE verifier. */
export async function storeOAuthState(shop: string, verifier = ''): Promise<string> {
  const nonce = secureNonce();
  await writeSettings({
    [`oauth_state_${shop}`]: JSON.stringify({ nonce, verifier, expires: Date.now() + STATE_MINUTES * 60_000 }),
  });
  return nonce;
}

/** Accept a state once. Returns its verifier, or null if it is not ours. */
export async function consumeOAuthState(shop: string, candidate: string): Promise<{ verifier: string } | null> {
  if (!candidate) return null;
  const sql = getDb();
  const rows = await sql`
    DELETE FROM settings
    WHERE key = ${`oauth_state_${shop}`} AND value::jsonb->>'nonce' = ${candidate}
    RETURNING value
  ` as Array<{ value: string }>;
  if (!rows[0]) return null;
  const state = JSON.parse(rows[0].value) as { verifier: string; expires: number };
  return state.expires > Date.now() ? { verifier: state.verifier } : null;
}
