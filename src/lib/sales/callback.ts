import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { ensureSchema } from '@/lib/migrate';
import { consumeOAuthState } from './settings';
import { salesStart } from './store';

/**
 * Where a shop sends the browser back after consent. The one-time state proves
 * the visit belongs to a connection we started. The result is shown in Sales.
 */
export function oauthCallback(
  shop: 'ebay' | 'etsy',
  connect: (code: string, verifier: string, request: NextRequest) => Promise<void>,
) {
  return async function GET(request: NextRequest) {
    const back = (result: string) => NextResponse.redirect(new URL(`/?sales=${shop}-${result}`, request.url));
    if (!(await auth())) return NextResponse.redirect(new URL('/', request.url));
    await ensureSchema();

    const params = request.nextUrl.searchParams;
    const state = await consumeOAuthState(shop, params.get('state') ?? '');
    if (params.get('error')) return back('declined');
    const code = params.get('code');
    if (!code || !state) return back('expired');
    try {
      await connect(code, state.verifier, request);
      // Orders count from the first connection; reconnecting keeps that date.
      await salesStart(shop);
      return back('connected');
    } catch (e) {
      console.error(`[sales] ${shop} connection failed:`, e instanceof Error ? e.message : e);
      return back('failed');
    }
  };
}
