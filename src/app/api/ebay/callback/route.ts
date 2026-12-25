import { oauthCallback } from '@/lib/sales/callback';
import { connectEbay } from '@/lib/sales/ebay';

export const GET = oauthCallback('ebay', code => connectEbay(code));
