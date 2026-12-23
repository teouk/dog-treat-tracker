/** Offline checks for turning shop orders into DEPO deductions: npm run verify:sales */
import { groupSales, linesFromShopify, planConfirm } from '../src/lib/sales/plan';

let failures = 0;
function check(label: string, ok: boolean) {
  console.log(`[${ok ? '  ok  ' : ' FAIL '}] ${label}`);
  if (!ok) failures++;
}

const line = (id: number, sku: string, quantity: number, extra = {}) => ({ id, sku, title: 'Item', quantity, current_quantity: quantity, ...extra });
const order = (id: number, line_items: unknown[], extra = {}) => ({
  id, name: `#${id}`, created_at: '2026-12-23T10:00:00Z', cancelled_at: null, financial_status: 'paid', test: false, line_items, ...extra,
});

const lines = linesFromShopify([
  order(1, [line(11, 'gls-a', 2), line(12, 'GLS-B', 1)]),
  order(2, [line(21, 'GLS-A', 3, { current_quantity: 1 })]),
  order(3, [line(31, 'GLS-A', 9)], { cancelled_at: '2026-12-23T11:00:00Z' }),
  order(4, [line(41, 'GLS-A', 9)], { financial_status: 'pending' }),
  order(5, [line(51, 'GLS-A', 9)], { financial_status: 'refunded' }),
  order(6, [line(61, 'GLS-A', 9)], { test: true }),
  order(7, [line(71, 'GLS-A', 9, { current_quantity: 0 }), line(72, '', 1, { requires_shipping: false }), line(73, 'GIFT', 1, { gift_card: true })]),
  order(8, [line(81, 'UNKNOWN', 1), line(82, '', 1)], { financial_status: 'partially_refunded' }),
]);
const ids = lines.map(l => l.lineId).join();
check('cancelled, unpaid, refunded, test, removed, gift and tip lines are left out', ids === '11,12,21,81,82');

const open = groupSales(lines, [
  { sku: 'GLS-A', name: 'A', variant: null, depo: 10, edited_at: '2026-12-23T12:00:00Z' },
  { sku: 'GLS-B', name: 'B', variant: null, depo: 0, edited_at: '2026-12-22T12:00:00Z' },
]);
const [a, b] = open.groups;
check('orders add up per SKU, ignoring case, after partial removals', a.sku === 'GLS-A' && a.sold === 3 && a.lines.length === 2);
check('a DEPO edit after an order is flagged, one before is not', a.editedAt !== null && b.editedAt === null);
check('unknown and blank SKUs are listed, not guessed', open.unmatched.map(l => l.lineId).join() === '81,82');

const all = ['11', '12', '21'];
const good = planConfirm({ lineIds: all, dismiss: ['81'], deduct: [{ sku: 'GLS-A', quantity: 2 }, { sku: 'GLS-B', quantity: 0 }] }, open);
check('an edited quantity is used and an unticked SKU is not deducted', good.ok && good.deduct.length === 1 && good.deduct[0].quantity === 2);
check('every shown line is recorded, including the unticked and dismissed', good.ok && good.lineSkus.size === 4);
const bad = (input: Parameters<typeof planConfirm>[0]) => { const r = planConfirm(input, open); return r.ok ? null : r; };
check('a line that is no longer open makes the list stale', bad({ lineIds: ['11', '999'], dismiss: [], deduct: [] })?.stale === true);
check('an unknown SKU cannot be sneaked in as a normal line', bad({ lineIds: ['81'], dismiss: [], deduct: [] })?.stale === true);
check('a SKU that was not shown is refused', bad({ lineIds: ['12'], dismiss: [], deduct: [{ sku: 'GLS-A', quantity: 1 }] })?.stale === false);
check('negative and fractional quantities are refused',
  !!bad({ lineIds: all, dismiss: [], deduct: [{ sku: 'GLS-A', quantity: -1 }] }) && !!bad({ lineIds: all, dismiss: [], deduct: [{ sku: 'GLS-A', quantity: 1.5 }] }));
check('the same SKU twice is refused', !!bad({ lineIds: all, dismiss: [], deduct: [{ sku: 'GLS-A', quantity: 1 }, { sku: 'GLS-A', quantity: 1 }] }));
check('an empty confirmation is refused', !!bad({ lineIds: [], dismiss: [], deduct: [] }));

console.log(failures ? `\n${failures} FAILED` : '\nSALES OK');
process.exit(failures ? 1 : 0);
