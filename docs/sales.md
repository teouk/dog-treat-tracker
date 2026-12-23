# Shop sales

**Sales** on the Inventory page lists Shopify orders whose packs have not come
off DEPO yet, added up per SKU. Nothing changes until someone confirms.

- Orders count from the first time the list is opened (`settings.sales_since_shopify`),
  since DEPO was counted by hand before then.
- Included: paid, part-paid, authorised and part-refunded orders. Left out:
  cancelled, unpaid, fully refunded and test orders, gift cards and tips.
- Unticking a SKU marks its orders handled without touching DEPO: the packs
  were made up from bulk.
- A SKU that matches nothing in the app is listed separately and never deducted.
- Refunds after confirming are not added back. Adjust DEPO if the pack returns
  in a sellable state.

`sales_lines` has one row per handled order line, with (channel, line) as its
primary key, so a line can only ever be deducted once. A confirmation is one
SQL statement: lines, DEPO, `stock_adjustments` (`source = 'sale'`) and
`sales_batches` all land or none do. Undo reverses the units actually taken off
and puts the orders back on the list.

Only order number, SKU, quantity and time are read. The Shopify token needs the
`read_orders` scope. Offline checks: `npm run verify:sales`.
