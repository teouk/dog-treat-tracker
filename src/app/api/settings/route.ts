import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import { ensureSchema } from '@/lib/migrate';
import { getDeductionSettings, setDeductionEnabled } from '@/lib/outbound';

async function settingsBody() {
  const deduct = await getDeductionSettings();
  return { deductOutboundAmazon: deduct.amazon, deductOutboundShopify: deduct.shopify };
}

export async function GET() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  await ensureSchema();
  return NextResponse.json(await settingsBody());
}

export async function PATCH(request: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  await ensureSchema();
  const body = await request.json().catch(() => ({}));

  if (typeof body.deductOutboundAmazon === 'boolean') {
    await setDeductionEnabled('amazon', body.deductOutboundAmazon);
  }
  if (typeof body.deductOutboundShopify === 'boolean') {
    await setDeductionEnabled('shopify', body.deductOutboundShopify);
  }

  return NextResponse.json(await settingsBody());
}
