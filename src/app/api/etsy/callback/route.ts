import { oauthCallback } from '@/lib/sales/callback';
import { connectEtsy } from '@/lib/sales/etsy';

export const GET = oauthCallback('etsy', (code, verifier, request) =>
  connectEtsy(code, verifier, `${request.nextUrl.origin}/api/etsy/callback`));
