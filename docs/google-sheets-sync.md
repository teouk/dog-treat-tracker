# Google Sheets sync (bridge spreadsheet)

The app writes stock straight into the bridge spreadsheet that the master
workbook (`tardu ltd. envarter`) reads through `IMPORTRANGE("…","Glorious_Stok!B1:I120")`.
It replaces the daily SellerBoard CSV upload and the legacy Apps Script.

| Column | Header | Written from |
|---|---|---|
| **G** | Depot On Hand | `inventory.shop_stock` (DEPO) |
| **H** | Shopify Qty | `inventory.shopify_quantity` |
| **I** | Amazon_Qty_UK | `inventory.fba_quantity` (Amazon `totalQuantity`) |

Nothing else in `Glorious_Stok` is ever written. The master workbook is never
touched.

## Safety guarantees

- **Only G, H and I on rows 2–120.** Every write goes through
  `assertSafeStockWrites` (`src/lib/sheets/match.ts`). It rejects any cell
  outside G/H/I, outside rows 2–120, on a row that was not matched to a SKU in
  the same read, any non-integer value and any cell written twice. One bad cell
  stops the whole batch before the request is sent.
- **No structural calls.** The code that touches `Glorious_Stok` contains no
  clear, sort, insert or delete. It uses one `values:batchUpdate` with
  `valueInputOption=RAW`, and only for cells whose value actually differs. The
  only tab the sync ever clears is `Sync_Audit`, and the stock tab can never be
  configured with that name.
- **Header check before every write.** G1/H1/I1 must read *Depot On Hand*,
  *Shopify Qty* and *Amazon_Qty_UK* (or their known aliases). The Item, FNSKU
  and product columns are found by header within B–F. If anything is off, the
  sync refuses, logs the reason and writes nothing.
- **Formulas are never overwritten.** A G/H/I cell holding a formula is
  skipped and listed in Sync_Audit.
- **Database first.** Sheet writes run after the database change is committed,
  in `after()`. A Google failure never fails, delays or rolls back a DEPO edit,
  delivery or channel sync. Every attempt, successful or not, is recorded in
  `sheet_sync_runs`.
- **One writer at a time.** A lease row (`sheet_sync_lock`, 45 s) serialises
  writers across Vercel instances. The holder reads the database *after* taking
  the lease, so the last write always carries the latest figures.

## Matching

Each sheet row's SKU (Item column) is compared case-insensitively and without
surrounding spaces, in this order:

1. **Alias** from `sheet_sku_aliases`. An alias may also **pin** a duplicated
   sheet SKU to one row (`target_row`). A pin is honoured only while that row
   still carries the SKU; otherwise every copy is left alone and flagged
   *stale pin*.
2. **Exact SKU.**
3. **FNSKU**, when exactly one app SKU carries it. FNSKUs are captured from the
   Amazon FBA summaries on each Amazon sync, so this tier starts working after
   the first sync following deploy.

Near misses that differ only in punctuation (e.g. `GLS--Y09` vs `GLS-Y09`) are
**suggested, never written**. Accept them with `npm run sheets:aliases -- --apply`.

Duplicated sheet SKUs without a pin follow the workbook sync's rule: write to
the only copy already holding stock, otherwise leave both alone. Known
duplicates today: `GLS-15CM-CSB344` and `GLS-BITES-BP51`. Pin them once so
they keep working when the live row sells down to 0:

```bash
npm run sheets:aliases -- --pin GLS-15CM-CSB344=<row> --pin GLS-BITES-BP51=<row>
```

An app SKU is written to at most one row. If two rows resolve to it, the
stronger match wins (pin > SKU > alias > FNSKU). On a tie, neither is written.

## When it writes

| Event | What happens |
|---|---|
| DEPO edit (`PATCH /api/inventory/[sku]`) | SKU queued → flushed after ~1.5 s debounce. Bursts (counting down a column with Enter) coalesce into a few writes. |
| Receive delivery (`POST /api/receipts`) | Received SKUs queued → same flush |
| Amazon stock / Amazon full / Shopify / eBay sync buttons | One full sync after the channel sync finishes |
| **Sync all** in the app | Amazon stock → Shopify → eBay, each called with `?sheet=skip` so none schedules its own sheet sync, then **exactly one** full sheet sync, awaited |
| 08:00 UTC cron (`/api/cron/daily`) | Amazon stock → Shopify → eBay (skipped when not connected) → **exactly one** full sheet sync, awaited |
| **Sync Google Sheet** (Sync all menu) | Full sync, awaited, with a summary |

Rate limits: each cycle is 1 read and at most 1 write (plus the audit on full
syncs), with at least 2.5 s between cycles. 429 and 5xx responses are retried
with backoff and `Retry-After` is honoured. A full sync that cannot get the
lease within 15 s is queued and run by the current holder.

## Sync_Audit tab

This tab is rewritten on every full sync, in the same spreadsheet. It shows:

- Status block (rows 4–6): last run (UK time), trigger, status. If a run fails,
  only this block is overwritten with `FAILED: …`.
- Counts.
- **Unmatched sheet rows**, with a suggested app SKU where one exists.
- **Stocked app SKUs not in the sheet** (DEPO + FBA > 0). For example,
  `LambCollagen-20Pcs` and `RabbitEar-1Kg-FBA` are missing from the 9 Sep copy.
- **Matched rows outside master valuation (rows 113–120).** Master
  `GLORIOUS!J113` sums only `J2:J112`, so stock on these rows is not valued.
- Non-exact matches (pin, alias, FNSKU).
- Rows left untouched (duplicate, stale pin, no SKU, ambiguous, formula cell).
- FNSKU disagreements between the sheet and Amazon.

## Environment variables

Set these in Vercel (Production) and in `.env.local` for the scripts.

| Variable | Value |
|---|---|
| `GOOGLE_SHEETS_SYNC_ENABLED` | `true` to switch on. Anything else means off: no queueing, no logging, no UI segment. |
| `GOOGLE_SHEETS_SPREADSHEET_ID` | The ID from the sheet URL (`/d/<ID>/edit`). Use **staging** first. |
| `GOOGLE_SHEETS_TAB_NAME` | Optional, default `Glorious_Stok` |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | `client_email` from the key JSON |
| `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY` | `private_key` from the key JSON, pasted as-is (the literal `\n` escapes are fine). Mark it **Sensitive**. |

If the flag is on but a value is wrong, the Google Sheet segment turns red with
the reason. Nothing is written.

## Staging setup

1. **Service account.** In Google Cloud Console, pick a project and enable the
   **Google Sheets API**. Go to IAM → Service Accounts → *Create*
   (`glorious-sheets-sync`). It needs no project roles. Then Keys → *Add key* →
   JSON. Keep the file outside the repo.
2. **Staging copy.** Open the production bridge, choose File → *Make a copy*,
   and name it `Glorious Bridge — STAGING`. In the copy, open Extensions → Apps
   Script → Triggers and confirm there are none.
3. **Share** the staging copy with the service-account email as **Editor**,
   with notifications off. Never share the master workbook with it.
4. **Protect.** In `Glorious_Stok`, go to Data → *Protect sheets and ranges* →
   *Sheet* → *Except certain cells* `G2:I120` → *Only you*. The service account
   then physically cannot edit B:F or the headers, or insert, delete or sort
   rows. `Sync_Audit` stays writable because it is a separate tab.
5. **Dry run** locally:
   ```bash
   npm run sheets:dry-run
   ```
   Check the reported layout, unmatched rows, duplicates and the planned cell
   changes (before → after). Fix SKUs with `npm run sheets:aliases` (`--apply`
   for suggestions, `--add SHEET=APP` for real typos, `--pin` for duplicates).
6. **Go live on staging.** Set the Vercel env vars, redeploy, and press **Sync**
   on the Google Sheet segment. Open `Sync_Audit`, then File → *Version history*
   to confirm only G:I cells changed.

## Diff_Check: legacy feed vs app (staging spreadsheet only)

SellerBoard keeps updating the production bridge during the parallel run. Pull
it into staging and compare **row by row**. Row *r* of the bridge is row *r* of
the legacy feed. A SKU lookup would raise false alarms on the duplicate SKUs.

1. Tab `Legacy_Feed`, cell A1:
   `=IMPORTRANGE("<PROD_BRIDGE_URL>","Glorious_Stok!B1:I120")`
   Click *Allow access* once. Bridge columns B:I land in A:H, so bridge `G` →
   Legacy `F`, `H` → `G`, `I` → `H`.
2. Optional tab `Prices`, cell A1: `=IMPORTRANGE("<MASTER_URL>","GLORIOUS!I2:I112")`
3. Tab `Diff_Check`, row 1:
   `Row | Item (app) | Item (legacy) | Aligned | Legacy Depot | App Depot | Δ Depot | Legacy Shopify | App Shopify | Δ Shopify | Legacy FBA | App FBA | Δ FBA | Flag`

   Row 2 (fill down to row 120). This assumes Item is in bridge **E**, so
   Legacy **D**:

   | Cell | Formula |
   |---|---|
   | A2 | `=ROW()` |
   | B2 | `=Glorious_Stok!E2` |
   | C2 | `=Legacy_Feed!D2` |
   | D2 | `=IF(TRIM(UPPER(B2))=TRIM(UPPER(C2)),"OK","ROW MISMATCH")` |
   | E2 | `=N(Legacy_Feed!F2)` |
   | F2 | `=N(Glorious_Stok!G2)` |
   | G2 | `=F2-E2` |
   | H2 | `=N(Legacy_Feed!G2)` |
   | I2 | `=N(Glorious_Stok!H2)` |
   | J2 | `=I2-H2` |
   | K2 | `=N(Legacy_Feed!H2)` |
   | L2 | `=N(Glorious_Stok!I2)` |
   | M2 | `=L2-K2` |
   | N2 | `=IF(D2<>"OK","ROW MISMATCH",IF(OR(G2<>0,J2<>0,M2<>0),"CHECK",""))` |

   If the dry-run reports Item in a different bridge column, use that letter in
   B2 and the letter one to its left in C2:

   | Item in bridge | B2 | C2 |
   |---|---|---|
   | C | `=Glorious_Stok!C2` | `=Legacy_Feed!B2` |
   | D | `=Glorious_Stok!D2` | `=Legacy_Feed!C2` |
   | E | `=Glorious_Stok!E2` | `=Legacy_Feed!D2` |

   **ROW MISMATCH** means the two spreadsheets no longer have the same SKU on
   that row, because someone edited one of them. Fix the alignment before
   trusting the Δ columns.

   If the legacy cells hold numbers as text, replace `N(x)` with
   `IFERROR(VALUE(x),0)`.

4. Summary cells, anywhere:
   - `=COUNTIF(N2:N120,"CHECK")`: rows whose numbers differ
   - `=COUNTIF(N2:N120,"ROW MISMATCH")`: rows that are out of alignment
   - Legacy value: `=SUMPRODUCT((Legacy_Feed!F2:F112+Legacy_Feed!H2:H112)*Prices!A1:A111)`
   - App value: `=SUMPRODUCT((Glorious_Stok!G2:G112+Glorious_Stok!I2:I112)*Prices!A1:A111)`

   The two value cells are the J113 total each feed would produce in the master.

## Parallel run (about 2 weeks)

Compare once a day, after both feeds have updated. Some deltas are only timing.

**Watch the FBA definition.** The app writes Amazon `totalQuantity`, which
includes inbound, reserved and unfulfillable units. With
`deduct_outbound_amazon = true`, units leave DEPO when shipped to Amazon, so DEPO
+ FBA stays consistent. SellerBoard may report fulfillable units only, so FBA
deltas around inbound shipments are expected. Decide which definition the
master should value before cutover.

**Exit criteria:**
- 0 unexplained Δ for 5 consecutive business days.
- 0 unmatched rows, or each one consciously accepted.
- No failed runs in `sheet_sync_runs`.

## Cutover

1. Share the **production** bridge with the service account (Editor) and apply
   the same protection (step 4 above).
2. **Stop the SellerBoard upload and the legacy script first.** Otherwise two
   writers will fight over G:I.
3. Set `GOOGLE_SHEETS_SPREADSHEET_ID` to the production bridge ID and redeploy.
4. Press **Sync**. Check `Sync_Audit`, then confirm the master's `ANA SAYFA!C14`
   looks right.

**Rollback:** set `GOOGLE_SHEETS_SYNC_ENABLED=false`, redeploy, and resume the
legacy upload. The database is unaffected either way.

## Operations

- **Logs:** `SELECT * FROM sheet_sync_runs ORDER BY created_at DESC LIMIT 20;`
- **Queue:** `SELECT * FROM sheet_sync_pending;` A row older than a minute shows
  as "N edits waiting" on the segment. Press **Sync** to clear it.
- **Dry run against production values:** `GET /api/sheets/sync` (signed in).
  It returns the planned changes without writing.
- **Offline checks:** `npm run verify:sheets`

### Box No and unit cost imports

Box No, unit cost and the low stock alert are per-SKU settings, edited in a
SKU's details drawer. Saving them never writes to the sheet or to History. Two
commands fill them in bulk. Both report what they would change and write
nothing unless given `--apply`, and both fill only empty values unless given
`--force`:

- `npm run sheets:import-meta [-- --apply] [--force]` reads Box No from the
  bridge tab's Box No column, which it finds by its header in A–F. It matches
  rows with the stock sync's own matcher (pinned row, SKU, alias, FNSKU). It
  only reads the sheet. Needs the `GOOGLE_SHEETS_*` settings.
- `npm run workbook:import-costs [-- --apply] [--force]` reads unit cost per
  pack from `Paket_Fiyatı` in the master workbook (`WORKBOOK_DRIVER`), skipping
  blank or zero prices. `-- --csv costs.csv` takes `sku,unit_cost` lines
  instead.

Even a dry run adds the new columns if the database doesn't have them yet.
That is the same idempotent step every deploy runs, and it changes no data.

### Files

- `src/lib/sheets/`: config, auth (RS256 JWT via `node:crypto`; no
  `googleapis` dependency), REST client, matching and write guard, queue and
  lease, sync cycles, audit, route hooks
- `src/lib/channel-handlers/`: Amazon stock and Shopify handlers shared by
  their routes and the daily cron
- `src/app/api/sheets/{sync,status}`, `src/app/api/cron/daily`
- `scripts/verify-sheets-sync.ts`, `scripts/sheets-dry-run.ts`, `scripts/sheets-aliases.ts`
- `src/lib/import-meta.ts`, `scripts/sheets-import-meta.ts`, `scripts/workbook-import-costs.ts`
