export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import { auth } from '@/auth';
import { getSheetSyncStatus } from '@/lib/sheets/sync';

/** What the Google Sheet segment of the sync rail shows. */
export async function GET() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    return NextResponse.json(await getSheetSyncStatus());
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error('[sheets] status failed:', message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
