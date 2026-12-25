# Shop sales

**Sales** on the Inventory page lists Shopify, eBay and Etsy orders whose packs
have not come off DEPO yet, added up per SKU across the shops. Nothing changes
until someone confirms.

- A shop's orders count from the first time it was read or connected
  (`settings.sales_since_<shop>`), since DEPO was kept by hand before then.
  Reconnecting keeps the first date.
- Left out: cancelled, unpaid and fully refunded orders, digital items, gift
  cards and tips. An eBay order with a cancellation being decided is held back
  and returns if the cancellation is refused.
- A part refund lowers the quantity only on Shopify. eBay and Etsy report the
  money, not the units, so change the number by hand.
- Unticking a SKU marks its orders handled without touching DEPO: the packs
  were made up from bulk.
- A SKU that matches nothing in the app is listed separately and never deducted.
- Refunds after confirming are not added back. Adjust DEPO if the pack returns
  in a sellable state.
- If one shop cannot be read, the others still work and its orders wait.

`sales_lines` has one row per handled order line, with (channel, line) as its
primary key, so a line can only ever be deducted once. A confirmation is one
SQL statement: lines, DEPO, `stock_adjustments` (`source = 'sale'`) and
`sales_batches` all land or none do. Undo reverses the units actually taken off
and puts the orders back on the list.

## Privacy

Only order number, SKU, title, quantity and time are used, and only the first
two, quantity and time are stored. Shopify is asked for just those fields. eBay
and Etsy always include the buyer's details in their replies; they are dropped
as each reply is read, and never stored, logged or sent to the browser.

## Connections

| Shop | Needs | Lasts |
|---|---|---|
| Shopify | stored token with `read_orders` | until revoked |
| eBay | `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET`, `EBAY_REDIRECT_URI` (the **RuName**, not a URL), `EBAY_ENVIRONMENT=production` | about 18 months |
| Etsy | `ETSY_KEYSTRING`, `ETSY_SHARED_SECRET` | 90 days after it was last used |

Press **Connect** in Sales to allow access. The callbacks are
`/api/ebay/callback` (registered in eBay's portal against the RuName) and
`/api/etsy/callback` (registered in the Etsy app, which must match exactly).
Both apps ask only to read. `/api/ebay/deletion` must stay: eBay disables the
keys without it.

Offline checks: `npm run verify:sales`.
