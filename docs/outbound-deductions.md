# Outbound stock deductions

When stock leaves the office for a sales channel's warehouse it is still
owned by the business, but it is no longer on the shelf. These deductions
keep `shop_stock` honest by removing those units as soon as the channel
confirms it has them in transit.

## Amazon — on by default

Source: FBA inbound shipments (`/fba/inbound/v0/shipments`), statuses
`WORKING`, `SHIPPED` and `RECEIVING`.

Each shipment line is recorded in `outbound_shipments` keyed by
`(channel, external_id, sku)`, where `external_id` is Amazon's shipment id.
The insert uses `ON CONFLICT DO NOTHING` and every other clause in the
statement is gated on that insert having produced a row, so re-running the
sync deducts nothing the second time. This is safe to run as often as you
like.

An FBA inbound shipment is an unambiguous signal — the pallet has physically
gone to Amazon — which is why this is enabled by default.

## Toggling

Stored in `settings` under `deduct_outbound_amazon`, and exposed at `GET`/`PATCH /api/settings`. The
Amazon toggle is on the Inventory page footer.

## Auditing

Every deduction writes a `stock_adjustments` row with `source = 'outbound'`
and a reason naming the shipment, so it appears in History → All movements
alongside manual changes and deliveries. A deduction that could not be
applied in full — because shop stock was already lower than the shipped
quantity — is clamped at zero and the applied amount is what gets logged,
not the requested amount.
