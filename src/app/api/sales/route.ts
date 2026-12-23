import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { ensureSchema } from '@/lib/migrate';
import { queueSheetWrite } from '@/lib/sheets/hooks';
import { syncWorkbookAfterStockChange } from '@/lib/workbook/auto-sync';
import { getShopifyToken, ShopifyError } from '@/lib/sales/shopify';
import { AlreadyConfirmed, confirmSales, lastBatch, openShopifySales } from '@/lib/sales/store';
import { planConfirm, type SalesResponse } from '@/lib/sales/plan';

export const dynamic = 'force-dynamic';
// Leaves room for the Google Sheet write that runs after the response.
export const maxDuration = 60;

function failure(e: unknown) {
  if (e instanceof ShopifyError) return NextResponse.json({ error: e.message }, { status: 502 });
  if (e instanceof AlreadyConfirmed) {
    return NextResponse.json(
      { error: 'Someone else just confirmed some of these orders. Nothing was deducted twice; the list has been refreshed.', stale: true },
      { status: 409 },
    );
  }
  console.error('[sales]', e);
  return NextResponse.json({ error: 'Something went wrong. DEPO was not changed.' }, { status: 500 });
}

/** GET — sold but not yet taken off DEPO. Reading it changes no stock. */
export async function GET() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    await ensureSchema();
    const [token, last] = await Promise.all([getShopifyToken(), lastBatch()]);
    if (!token) {
      return NextResponse.json({ connected: false, since: '', groups: [], unmatched: [], last } satisfies SalesResponse);
    }
    const { since, groups, unmatched } = await openShopifySales(token);
    return NextResponse.json({ connected: true, since, groups, unmatched, last } satisfies SalesResponse);
  } catch (e) {
    return failure(e);
  }
}

const strings = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(String))] : []);

/**
 * POST { lineIds, dismiss, deduct: [{ sku, quantity }] } — confirm what was
 * shown. All the lines are marked handled; only `deduct` comes off DEPO.
 */
export async function POST(request: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const actor = session.user?.email || null;
  const body = await request.json().catch(() => ({}));

  try {
    await ensureSchema();
    const token = await getShopifyToken();
    if (!token) return NextResponse.json({ error: 'Shopify is not connected' }, { status: 400 });

    const open = await openShopifySales(token);
    const plan = planConfirm({
      lineIds: strings(body.lineIds),
      dismiss: strings(body.dismiss),
      deduct: Array.isArray(body.deduct)
        ? body.deduct.map((d: { sku?: unknown; quantity?: unknown }) => ({ sku: String(d?.sku ?? ''), quantity: Number(d?.quantity) }))
        : [],
    }, open);
    if (!plan.ok) return NextResponse.json({ error: plan.error, stale: plan.stale }, { status: plan.stale ? 409 : 400 });

    const lines = [...plan.lineSkus].map(([id, appSku]) => ({ ...open.lines.get(id)!, appSku }));
    const result = await confirmSales(lines, plan.deduct, actor);
    await queueSheetWrite(plan.deduct.map(d => d.sku), 'sales', actor);
    return NextResponse.json({
      success: true, ...result, skus: plan.deduct.length,
      workbook: await syncWorkbookAfterStockChange('Shopify sales', actor),
    });
  } catch (e) {
    return failure(e);
  }
}
