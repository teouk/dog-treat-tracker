import { NextResponse } from 'next/server';
import { auth } from '@/auth';
import { getDb } from '@/lib/db';
import { ensureSchema } from '@/lib/migrate';
import { GROUPED_INVENTORY_SQL, prettifyName, deriveVariantLabel } from '@/lib/grouping';

type Raw = {
  sku: string;
  product_name: string | null;
  fba_quantity: number;
  shop_stock: number;
  shopify_quantity: number;
  ebay_quantity: number;
  ebay_listing_count: number;
  fba_inbound: number;
  fba_fulfillable: number;
  fba_reserved: number;
  fba_unfulfillable: number;
  box_no: string | null;
  unit_cost: number | null;
  low_stock_threshold: number | null;
  on_amazon: boolean;
  on_shopify: boolean;
  on_ebay: boolean;
  last_sync_at: string | null;
  shopify_synced_at: string | null;
  ebay_synced_at: string | null;
  variant_label: string | null;
  group_key: string;
  shop_name: string | null;
  derived_name: string | null;
  display_name: string | null;
};

export async function GET() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  await ensureSchema();
  const sql = getDb();
  const rows = (await sql.query(GROUPED_INVENTORY_SQL)) as Raw[];

  const items = rows.map(r => ({
    sku: r.sku,
    product_name: r.product_name,
    fba_quantity: r.fba_quantity,
    shop_stock: r.shop_stock,
    shopify_quantity: r.shopify_quantity,
    ebay_quantity: r.ebay_quantity,
    ebay_listing_count: r.ebay_listing_count,
    fba_inbound: r.fba_inbound,
    fba_fulfillable: r.fba_fulfillable,
    fba_reserved: r.fba_reserved,
    fba_unfulfillable: r.fba_unfulfillable,
    box_no: r.box_no,
    unit_cost: r.unit_cost,
    low_stock_threshold: r.low_stock_threshold,
    on_amazon: r.on_amazon,
    on_shopify: r.on_shopify,
    on_ebay: r.on_ebay,
    last_sync_at: r.last_sync_at,
    shopify_synced_at: r.shopify_synced_at,
    ebay_synced_at: r.ebay_synced_at,
    variant_label: r.variant_label || deriveVariantLabel(r.product_name, r.sku),
    group_key: r.group_key,
    // A user-set display_name is used verbatim, and so is the shop's own
    // name. `prettifyName` exists to tame Amazon and Shopify marketing titles,
    // and it cuts at " - " — which is precisely where the shop's names carry
    // their meaning: "COW TAIL 15 CM - STICK" and "- JUMBO" are different
    // products, and prettifying collapsed both to "COW TAIL 15 CM".
    group_name: r.display_name?.trim()
      ? r.display_name.trim()
      : r.group_key.startsWith('shop:')
        ? (r.derived_name?.trim() || r.sku)
        : prettifyName(r.derived_name, r.sku),
    group_name_is_override: !!r.display_name?.trim(),
  }));

  return NextResponse.json(items);
}
