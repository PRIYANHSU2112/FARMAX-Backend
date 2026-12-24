# accounting-service (D-84)

The general ledger of FarmX, on :3021 (`/v1/admin/accounting/*`, Swagger tag **Admin Accounting**).
Double entry in whole paise. Steps 0 to 5 of the plan are built: the books, entries made by hand, months and test
mode, the entries FarmX posts by itself for an order (sale, purchase, payment, refund, vendor payable), what
happens with a vendor after that (daily bills, invoices, fees, TDS and payouts), returned, lost and damaged goods, and
all other money: vets and labs, ads, wallet and points, drivers, FarmX's own stock, expenses and other sales.

## Rules the database keeps by itself

Migration `20261231620010_accounting_ledger`. They hold even when code is wrong:

- Every journal balances at COMMIT (debits = credits = its total, 2 lines or more).
- Posted journals and lines are never changed or deleted. A mistake is corrected by a reversing entry.
- Only the ledger's own trigger writes `acc_balances` and `acc_party_balances`.
- Nothing posts on or before a locked month, also not in a month that never had an entry.
- In LIVE books nothing posts before the start date, nothing can be cleared, and LIVE never goes back to TEST.
- A voucher or a reopen request is never approved by the person who made it (Super Admin included).
- The audit trail only grows.

## Posting

`LedgerService.post(tx, entries)` is the **only** way into the ledger. Call it inside the transaction of
the fact it records. `sourceKey` names the fact (`voucher:<id>`), so a repeat returns the entry that is
already there. Postings run one at a time (advisory lock), which gives continuous numbers `JV-2627-000001`.

Balances are kept per account × month × GSTIN and per party × account × month. A running balance is the
whole earlier months plus the lines of the current month, so a page costs the same in year five.

## Entries that post by themselves

Nobody types a sale. accounting-service reads the money records of their owners (internal feeds, in change order,
`@farmx/common/feeds`) and posts each fact once. An event only says "read now"; the hourly read fills any gap.

| Source (`sync.sources.ts`)                                              | Owner              | Posts                                                                                                                            |
| ----------------------------------------------------------------------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `vendors`, `items`                                                      | warehouse, product | Names, GSTINs, HSN, GST rate and unit code (no entries)                                                                          |
| `invoices`                                                              | order-service      | Credit notes `cn:`, and the register of invoices                                                                                 |
| `dispatches`                                                            | warehouse          | `sale:` of the invoice and `vsale:` per stock lot, **together**, when the goods leave                                            |
| `payables`                                                              | vendor-service     | `vsale:` (same key), `vdue:` at delivery, `vrev:` for goods the vendor bears, `vloss:`                                           |
| `vendor_bills`                                                          | vendor-service     | The register of daily bills (no entry: the purchase is already booked per sale)                                                  |
| `vendor_charges`                                                        | vendor-service     | Fees taken from a payout: vendor payable to income, with GST if the rule says so                                                 |
| `vendor_payouts`                                                        | vendor-service     | Each payment, its TDS, and a payment the vendor's bank returned                                                                  |
| `payments`, `refunds`                                                   | payment-service    | `cap:` and `ref:`: orders, services and wallet top-ups, from Razorpay or the wallet                                              |
| `consultations`, `lab_bookings`                                         | vet-service        | `svc:` income with our invoice (`SV-`) once the service was given, `svcc:` what we owe the vet or lab, `svcr:` a part given back |
| `ad_invoices`, `ad_payments`, `ad_refunds`, `ad_payouts`, `ad_bookings` | ads-service        | Wallet top-ups, ad invoices and vouchers, income per delivered day, money back                                                   |
| `wallet_entries`                                                        | wallet-service     | `wal:` points turned into wallet money, corrections by staff                                                                     |
| `driver_statements`                                                     | logistics-service  | `drv:` pay and TDS, `drvp:` each payment, `drvr:` a payment the bank returned                                                    |
| `supplier_invoices`, `debit_notes`                                      | warehouse          | `sup:` and `dn:` goods FarmX bought for itself                                                                                   |
| `valuations`                                                            | warehouse          | `val:` closing stock of a locked month, taken back on the 1st (`valr:`)                                                          |
| `transfer_invoices`                                                     | warehouse          | `tri:` own stock moved to another GSTIN: branch transfer and IGST on both sides                                                  |
| `stock_losses`                                                          | warehouse          | `wloss:` own stock lost, and claims on the logistics partner                                                                     |

- **A record that will not post** goes to Needs attention with its reason and is tried again every 10 minutes. The
  others go on. It leaves the list by itself once it posts.
- **Dispatch draft:** when a shipment is ready and its invoice is issued, warehouse-service calls
  `POST /internal/accounting/drafts`. The draft holds the sale and the purchase, priced by vendor-service. No price →
  no draft, and the gate refuses the truck. A draft is in no report.
- **Night run (00:40 IST):** reads three days again, books the GST of invoices whose goods had not left at the
  month end (`undispatched:`), and checks sales, payables, balances and items. It also lists vendor payables unpaid
  150 days after their bill, because input GST must be given back at 180 days.
- **Goods lost, damaged or returned (step 4):** the warehouse decides who bears each unit.
  - The vendor, or nobody (restocked): the purchase is reversed (`vrev:`).
  - FarmX or the carrier, after the sale: cost of sales and input GST move to **Stock loss** (`vloss:`), the vendor is
    still paid. The carrier: a claim in **Logistics claims** as well, against **Stock loss recovered**.
  - Before the sale (a write-off, a transfer loss): Stock loss against the vendor payable, due at once.
  - The input GST part follows the rule `loss.gst_reversed`.
- **Waiting too long:** a returned unit or a loss case nobody decided for 3 days, and vendor stock a count
  corrected, are listed under Needs attention.
- **TDS on goods** posts at the payment, or at dispatch when the rule `tds.vendor_at_dispatch` says so. vendor-service
  reads the same rule (`GET /internal/accounting/rules?day=`), so the payout and the books always agree.
- **New source:** add it to `SOURCES` with its feed, its event and an `apply` that uses `ctx.post` and `ctx.doc`.

### Services, ads and drivers (step 5)

- **Services:** the farmer pays first. If a GST rate is set (`gst.vet_bps`, `gst.lab_bps`), GST is owed on that receipt.
  Income is booked when the service was given, and the farmer gets an invoice from us (a bill of supply while the rate is 0).
- **Ads:** a top-up is the vendor's money, not income. Income is booked per delivered ad day. A bonus is never booked: it is a
  gift that only lowers the price. The page **Ad Wallets** puts each wallet next to the books; a difference is raised.
- **Points** are an expense when they are turned into wallet money. With `points.liability` the open points are booked as
  a liability at the month end.

## Bills, payments and other sales

What people enter themselves. Each paper is a voucher that a second person approves; then it is in the books and, if money
is still open, on **Open bills**.

| Paper               | Made with                                                  | Number                                 |
| ------------------- | ---------------------------------------------------------- | -------------------------------------- |
| Expense bill        | `POST /expense-bills` (accounts, GST, TDS, scan)           | `EB-2627-0001`                         |
| Vet or lab bill     | `POST /provider-bills` (all finished services up to a day) | `PB-2627-0001`                         |
| Invoice, other sale | `POST /sales-invoices`                                     | `OS-2627-00001`, given at the approval |
| Its credit note     | `POST /sales-invoices/:id/credit-note` (whole or per line) | `OC-2627-00001`, given at the approval |
| Money received      | `POST /receipts`                                           | `RV-2627-0001`                         |

- **Open bills** (`GET /open-bills`): supplier invoices, debit notes, expense and provider bills, our other-sales invoices.
  Above 0 = to pay, below 0 = the party owes us.
- **Payment** (`POST /payments`, `PV-`): one payment for chosen bills of one party, whole or in part; a chosen debit note
  lowers it. Three steps by at least two people: made → approved by someone else → the transfer entered with its UTR, never by
  the approver. The bank sent it back: reported with proof, confirmed by someone else, then the bills are open again.
- **TDS** on professional fees (`tds.professional_*`) is taken from a vet's or lab's bill once the year is above the
  limit, on the whole year; what one bill cannot carry waits for the next.
- **The same bill twice** (party, number, financial year) is refused. A bill with GST unpaid for 150 days is raised: at 180
  days its input GST must be given back.
- **A debit note that vendor settlement already took from a payout** is closed for that part, in either order.
- **An issued invoice is never reversed,** only credited. An expense bill, provider bill or receipt can be reversed while no
  payment holds it.

## Consignment Register

`GET /consignment` (and `/totals`): the vendor stock in the warehouses by vendor, batch and bin, with the challan date,
the last day (180 days) and the units still undecided. It is read live from the warehouse, holds no value and has no
entry: goods on sale or return are not in the books until they are sold.

## Choices of the accountant

`GET/POST /rules` (Settings → Accounting rules): each choice has a safe value and is changed from a date on, so earlier
entries keep the old one. Defaults: GST on lost goods is not claimable; vendor TDS off; vet and lab TDS 10 % above
₹50,000; reverse charge, TCS, GST on vendor charges and points as a liability off.

## Read-only details for the accountant

`GET /documents/:type/:id` needs only `accounting.view` and opens any invoice, bill, credit note, payment or refund from a
ledger line. `GET /warehouses` and `GET /staff?ids=` give the names these pages show, so the accountant needs no other
permission. Phone, email and account numbers are masked by the server. PDFs open through `…/file` and are audited.

## Test books and Rebuild

The books start in TEST mode, and every Accounting page says so. **Rebuild** clears the entries, opens every
month, posts the approved vouchers again and reads every source from its first record. Going LIVE is not in the panel yet: it comes after the accountant has checked one
real month (STOP B in the plan).

## Who may do what

| Permission           | Allows                                                                        |
| -------------------- | ----------------------------------------------------------------------------- |
| `accounting.view`    | Read everything                                                               |
| `accounting.manage`  | Accounts, parties, make / cancel / reverse entries                            |
| `accounting.approve` | Approve or reject entries of someone else; withdraw test opening balances     |
| `accounting.close`   | Lock a month, ask to reopen it, settings, Rebuild                             |
| `accounting.reopen`  | Decide on a reopen request, **only together with the Managing Director role** |
| `accounting.export`  | Downloads (later step)                                                        |

`db:seed` adds two fixed roles: **Managing Director** (view, reopen) and **Chartered Accountant** (view,
export). Every write refuses the Chartered Accountant role, whatever else the user holds.

## Tests

```
ACCOUNTING_IT_DATABASE_URL=postgresql://farmx@127.0.0.1:5434/farmx npx vitest run
```

The database must be a private test database in TEST mode: the tests rebuild its books.

## Before the first deploy

1. Migrations `20261231620000` to `20261231730002`, then `db:seed`. They must be in the database before the new code runs.
2. Give the finance roles their new permissions in the Roles screen; two people need `accounting.approve`.
3. Create the Managing Director and Chartered Accountant users with these roles.
4. `ACCOUNTING_SERVICE_URL` for warehouse-service (in the compose files). For accounting-service the same `SELLER_GSTIN`,
   `SELLER_LEGAL_NAME` and `SELLER_ADDRESS` as order-service (they are printed on its invoices) and `MEDIA_SERVICE_URL` (scans).
5. Order of the switch: vendor-service with the due rule first, then `fulfilment.invoiceAt` = Ready to dispatch, and last
   `fulfilment.titleCutoverAt` (see `docs/warehouse/README.md`, D-84).
