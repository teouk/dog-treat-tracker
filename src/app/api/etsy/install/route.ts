import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { ensureSchema } from '@/lib/migrate';
import { etsyConfigured, etsyConsentUrl, newVerifier } from '@/lib/sales/etsy';
import { storeOAuthState } from '@/lib/sales/settings';

/** Sends the signed-in person to Etsy to allow reading orders. */
export async function GET(request: NextRequest) {
  if (!(await auth())) return NextResponse.redirect(new URL('/', request.url));
  if (!etsyConfigured()) return NextResponse.redirect(new URL('/?sales=etsy-setup', request.url));
  await ensureSchema();
  const verifier = newVerifier();
  const state = await storeOAuthState('etsy', verifier);
  return NextResponse.redirect(etsyConsentUrl(state, verifier, `${request.nextUrl.origin}/api/etsy/callback`));
}
