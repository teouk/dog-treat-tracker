import crypto from 'node:crypto';
import { getDb } from '@/lib/db';

let migrationRan = false;

/**
 * Idempotent migration for security-related tables.
 *   - login_attempts: rate-limit failed credentials sign-ins
 *   - The shopify_oauth_state row lives in the existing `settings` table
 */
export async function ensureSecurityColumns(): Promise<void> {
  if (migrationRan) return;
  const sql = getDb();
  await sql`
    CREATE TABLE IF NOT EXISTS login_attempts (
      email TEXT NOT NULL,
      attempt_at TIMESTAMPTZ DEFAULT NOW(),
      success BOOLEAN NOT NULL DEFAULT FALSE
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_login_attempts_email_time ON login_attempts(email, attempt_at)`;
  migrationRan = true;
}

/**
 * Cryptographically secure random hex string for OAuth state nonces.
 */
export function secureNonce(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Returns true if the email has too many recent failed login attempts.
 * Threshold: 10 failed attempts within the last 15 minutes.
 */
export async function isLoginRateLimited(email: string): Promise<boolean> {
  if (!email) return false;
  await ensureSecurityColumns();
  const sql = getDb();
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const rows = await sql`
    SELECT COUNT(*)::int AS cnt FROM login_attempts
    WHERE email = ${email} AND success = FALSE AND attempt_at > ${since}
  ` as Array<{ cnt: number }>;
  return (rows[0]?.cnt || 0) >= 10;
}

export async function recordLoginAttempt(email: string, success: boolean): Promise<void> {
  if (!email) return;
  try {
    await ensureSecurityColumns();
    const sql = getDb();
    await sql`INSERT INTO login_attempts (email, success) VALUES (${email}, ${success})`;
    if (success) {
      // Clear any failed-attempt history on successful login
      const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      await sql`DELETE FROM login_attempts WHERE email = ${email} AND success = FALSE AND attempt_at > ${since}`;
    }
  } catch {
    // Never block a login because logging failed
  }
}

/**
 * Constant-time string compare. Use for credentials checks.
 */
export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf-8'), Buffer.from(b, 'utf-8'));
  } catch {
    return false;
  }
}
