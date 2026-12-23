import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { ensureSchema } from '@/lib/migrate';
import { queueSheetWrite } from '@/lib/sheets/hooks';
import { syncWorkbookAfterStockChange } from '@/lib/workbook/auto-sync';
import { undoSales } from '@/lib/sales/store';

export const maxDuration = 60;

/** POST { id } — reverse one confirmation. A second call changes nothing. */
export async function POST(request: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const actor = session.user?.email || null;
  const body = await request.json().catch(() => ({}));
  if (typeof body.id !== 'string' || !body.id) return NextResponse.json({ error: 'id is required' }, { status: 400 });

  await ensureSchema();
  const result = await undoSales(body.id, actor);
  if (!result.undone) return NextResponse.json({ error: 'That confirmation was already undone' }, { status: 409 });
  await queueSheetWrite(result.skus, 'sales-undo', actor);
  return NextResponse.json({ success: true, units: result.units, workbook: await syncWorkbookAfterStockChange('Undo Shopify sales', actor) });
}
