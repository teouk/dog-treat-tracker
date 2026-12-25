import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { ensureSchema } from '@/lib/migrate';
import { ebayConfigured, ebayConsentUrl } from '@/lib/sales/ebay';
import { storeOAuthState } from '@/lib/sales/settings';

/** Sends the signed-in person to eBay to allow reading orders. */
export async function GET(request: NextRequest) {
  if (!(await auth())) return NextResponse.redirect(new URL('/', request.url));
  if (!ebayConfigured()) return NextResponse.redirect(new URL('/?sales=ebay-setup', request.url));
  await ensureSchema();
  return NextResponse.redirect(ebayConsentUrl(await storeOAuthState('ebay')));
}
