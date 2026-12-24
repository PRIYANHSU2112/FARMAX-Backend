# vendor-service (:3020) — D-77 vendor settlement + D-79 vendor platform

vendor-service owns the vendor money side. Its first feature is `settlement` (Figma W19.04, .05, .07, .08 + vendor terms + payout accounts). It owns no stock and never reads warehouse tables. Facts come from warehouse events and internal reads:

- `warehouse.title_transferred.v1` / `warehouse.title_reversed.v1` → a payable per title event, priced after a read of `GET /internal/wms/title-events/:id`.
- `shipment.status_changed.v1` (DELIVERED / FULFILLED) → payables of that shipment fall due (D-84).
- `warehouse.vendor_charge_raised.v1` → a deduction (SOR storage). Since D-84 a write-off charges nothing: goods lost at the vendor's risk are already the vendor's loss.

D-79 (2026-12-15) adds the vendor platform: one vendor identity, onboarding, agreements, licences, catalogue checks, procurement, liquidation, demand, reports, dashboard and search, plus the vendor portal routes `/v1/vendor/*`. See **D-79 vendor platform** below.

Gateway: `/v1/admin/settlements/*` → `/admin/settlements/*` (admin audience only). `/internal/settlements/*` is never routed (D-27).

## Money rules

- **Paise:** all money is integer paise (`BigInt` in the DB, numbers in JSON).
- **Payable** = gross − commission + GST on (gross − commission).
  - `RATE` terms: gross = the term rate × qty.
  - `COMMISSION` terms: gross = the realised unit price × qty (LOSS: the list-price snapshot of the title event). Commission = max(bps × gross, min fee × qty), capped at gross.
  - GST is at the SKU's rate (`gstRate` from the title event). Half-up rounding per line.
- **Terms** (VT-) are versioned and never retroactive. A variant term beats the vendor's `ALL` term. The term version is snapshotted on the payable.
- **Payable states:**
  - `PENDING_PRICING` → `ACCRUED` → `IN_RUN` → `SETTLED`.
  - `ACCRUED` → `ON_HOLD` (with prevStatus) → back.
  - No term yet: the payable stays pending and is retried by the 15-min sweep.
  - No price or rate: `ON_HOLD` with reason `NO_PRICE` / `NO_RATE`. Release takes a manual unit price.
- **Due date (D-84): a vendor is never paid before delivery.** A run takes a payable only when `dueAt` is set.
  - Due at once: LOSS, and titles that pass at DELIVERY or FULFILMENT.
  - Titles that pass at RESERVATION or DISPATCH: `dueAt` stays empty until the shipment is delivered. Then the delivered units (`delivered` in the title read) become due.
  - Part delivery: the payable is split. `part` 0 keeps the delivered units and is due; the missing units become the next part (same `titleEventId`) and stay not due. The parts always add up to the whole, to the paisa.
  - Missing units become due when the warehouse confirms them (15-min sweep, each looked at every 6 hours).
  - Units that came back or never arrived wait until the warehouse decides who bears them. FarmX or the carrier (`KEPT` title event): they are due from that decision. The vendor: the sale is reversed.
  - Payables from before the change got `dueAt` = title time, so they behave as before.
- **KEPT** (D-84) = the vendor's sale stands although the buyer does not have the goods. The row itself moves no money; it makes the sale due and tells the books who bears the loss (`borneBy`).
- **REVERSAL** payables are negative, pro-rata of the original payable. If the original is still pending, the reversal waits.
  - Sale never due (cancelled or returned to the warehouse before delivery): sale and reversal both become `CLOSED`. No other payout pays for it.
  - Sale due or paid: the reversal is deducted in the next run.
- **Offers (D-84):** a title carries what the vendor and FarmX each paid of the discount per unit. `RATE` terms take the vendor's part off the rate; `COMMISSION` terms add FarmX's part back before the margin. A promotion names its payer with `fundedByVendorId` (empty = FarmX).
- **Daily bill (D-84, `VB-`):** what FarmX bought from a vendor on one IST day for one FarmX GSTIN. Every priced payable goes on the bill of that day. It has the units, value and GST split (CGST + SGST or IGST) the vendor must invoice.
  - Goods of the same day that come back leave the bill. Later ones go on the day's `CREDIT_NOTE` bill (negative amounts), which needs the vendor's credit note.
  - A bill takes an invoice only once its day is over. The vendor is told after midnight.
- **Vendor invoice against bills:** one invoice covers 1–31 bills of one kind and one GSTIN. It matches when units are equal and the amount is within `SETTLEMENT_INVOICE_TOLERANCE_PAISE`.
  - No match: only the **GST** waits. The value of the goods is always paid.
  - A new upload for the same bills replaces the wrong one. Staff can also accept the difference, or send it back with a reason.
  - Finance can enter the invoice of a vendor who mailed it (`POST /bills/:id/invoice`). The numbers are not filled in for them on purpose.
- **GST hold:** a run pays the GST of a payable only when its bill is matched or accepted. GST matched after the goods were paid is added to the next run (`gstReleasedPaise`).
- **LOSS** payables come from SOR/JIT stock lost or damaged in FarmX custody, so the vendor is still paid. Their sum per node is warehouse D-76 K5 `sorLossValue`, read over `GET /internal/settlements/loss-totals`.
- **Deductions** (DED-):
  - Sources: event-raised (PENDING_APPROVAL), manual (DRAFT → submit), or from an approved reversal.
  - Approval: approver ≠ maker.
  - Applied whole in the next run: `APPROVED` → `APPLIED` with the `runId`, row-count checked.
- **Runs** (SET-): one per vendor per IST working day.
  - Generation: the cron runs at `SETTLEMENT_CUTOFF_IST` + 1 min, or manually for a past or present day. It takes an advisory lock on vendor + day and uses the unique (vendorId, runDate).
  - The run claims payables that are priced and due before the cut-off, plus approved deductions. Net ≤ 0 is skipped (`NET_NOT_POSITIVE`).
  - **Net** = goods + GST − GST held + GST released − deductions − TDS.
  - A rejected run keeps its day: its payables go back to `ACCRUED` and join the next day's run.
- **Approval:** nobody approves or pays their own payout, **Super Admin included** (exception to D-82).
  - Approver ≠ submitter / generator. `POST /runs/approve` decides up to 50 runs at once; each answers for itself.
  - Net ≥ `SETTLEMENT_DUAL_CONTROL_PAISE` → `PENDING_DUAL`: a second approver with `settlements.reverse` (Super Admin), ≠ the first.
- **Payout (manual):** finance pays from the bank, then records `mark-paid` with the UTR (unique), the paid time and proof. Payer ≠ approvers. Every payment is an attempt (`vnd_payments`: run + attempt). RazorpayX payouts are Future.
- **Payment returned (D-84):** the vendor's bank sent the money back. Finance reports it on the PAID run with proof (`payment-returned`); **another person** confirms it. The run is APPROVED again and is paid with a new UTR. Nothing is deducted.
- **Reversal** (REV-): Super Admin only (`settlements.reverse`), on a PAID run, up to its net minus earlier reversals. Approval (≠ raiser) creates an APPROVED deduction netted in the vendor's next run.
- **Statements** (VST-): immutable snapshot of payables, deductions and payments for a vendor and dates (≤ 92 days, not in the future). PDF and CSV (formula-injection safe).
- **Payout accounts:**
  - Stored encrypted: AES-256-GCM with a `kid` key set, `VENDOR_PAYEE_KEYS` / `VENDOR_PAYEE_KID`. Last 4 digits and IFSC are kept in clear.
  - Lists show a masked account. `GET …/payees/:vendorId` returns `configured: false` when none exists.
  - **A change is a request (D-84), the first account too.** It needs proof. Another person checks the proof, **calls the vendor on the number FarmX already had**, writes a note and approves. Until then no run of that vendor is approved or paid. The vendor is told.
  - Accounts from before the change have no checker (`checkedAt` empty). Ask for each one again once.
  - The full number is read only through `GET …/runs/:id/payee` (APPROVED run, `settlements.manage`, not by that run's approver, audited, `cache-control: no-store`).
- **Exposure** = payables accrued + in a run, not paid. At or above `SETTLEMENT_EXPOSURE_CEILING_PAISE`: `settlement.exposure_alert.v1` once per IST day (advisory lock + audit marker) → finance push (`settlements.approve`).
- **TDS on goods:** the rule comes from accounting-service (`GET /internal/accounting/rules`), dated. Default: off. On: the rate applies to the value above the yearly limit, per vendor, at payment or at dispatch. The last good answer is kept; a run is not made while no rule was ever read. **TCS:** not computed.

## Screen → API (admin, `/v1/admin/settlements`)

| Screen                         | APIs                                                                                                                                                                                                                                                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vendor Payouts overview / risk | `GET /kpis` (30 s cache), `GET /metrics?from&to` (D-76 #21 exposure, #47 K2 same-day payout, #48 lag), `GET /metrics/reversals` (#51, `settlements.reverse`)                                                                                                                                       |
| Vendor terms                   | `GET/POST /terms`, `GET/PATCH /terms/:id` (DRAFT), `POST /terms/:id/submit\|approve\|reject`                                                                                                                                                                                                       |
| W19.04 Payables                | `GET /payables?vendorId&status&from&to`, `GET /payables/:id` (snapshot + history), `POST /payables/:id/hold\|release` (money key)                                                                                                                                                                  |
| W19.07 Deductions              | `GET/POST /deductions`, `GET /deductions/:id`, `POST /deductions/:id/submit\|approve\|reject\|cancel`                                                                                                                                                                                              |
| W19.05 Runs                    | `GET /runs?vendorId&status&from&to`, `GET /runs/:id`, `POST /runs/generate {day?, vendorId?}`, `POST /runs/approve {ids, note}`, `POST /runs/:id/submit\|approve\|reject\|hold\|release`, `POST /runs/:id/mark-paid {utr, paidAt, proofReceipt?}`, `GET /payments/:id/file`, `GET /runs/:id/payee` |
| To pay now (D-84)              | `GET /positions` (per vendor: due, not due, GST held, deductions, account state)                                                                                                                                                                                                                   |
| Daily bills (D-84)             | `GET /bills?vendorId&status&kind&from&to`, `GET /bills/:id`, `POST /bills/:id/invoice`                                                                                                                                                                                                             |
| Vendor invoices                | `GET /invoices`, `GET /invoices/:id`, `POST /invoices/:id/resolve {accept, note}`                                                                                                                                                                                                                  |
| Returned payments (D-84)       | `POST /runs/:id/payment-returned`, `GET /payment-returns[/:id[/file]]`, `POST /payment-returns/:id/approve\|reject`                                                                                                                                                                                |
| Reversals                      | `GET/POST /reversals`, `GET /reversals/:id`, `POST /reversals/:id/approve\|reject`                                                                                                                                                                                                                 |
| W19.08 Statements              | `GET/POST /statements`, `GET /statements/:id`, `GET /statements/:id/pdf`, `GET /statements/:id/export.csv`                                                                                                                                                                                         |
| Payout accounts                | `GET /payees/:vendorId`, `PUT /payees/:vendorId` (= a request), `GET /payee-changes[/:id[/file]]`, `POST /payee-changes/:id/approve\|reject`                                                                                                                                                       |
| History tab                    | `GET /history/:id` (append-only audit)                                                                                                                                                                                                                                                             |

Every write takes an `Idempotency-Key`. Money writes require it (`hold`, `release`, `approve`, `mark-paid`, reversals). Versioned rows take `expectedVersion` (409 `VERSION_CONFLICT`). Reasons are 5–500 characters.

Permissions: `settlements.view` (reads), `settlements.manage` (maker, payer), `settlements.approve` (checker), `settlements.reverse` (dual control, reversals: Super Admin only), `settlements.export` (PDF/CSV).

Admin panel: `admin-panel/src/screens/defs/settlement.ts` (Finance › Vendor Payouts: overview, payouts, payables, deductions, vendor terms, statements, risk, reversals, payout accounts) plus 9 Approvals Inbox queues. Accounting › Vendor Settlements shows the same records in read-only registers.

## Jobs (BullMQ queue `vendor-jobs`, IST)

- `price-payable`: one per title event, jobId `price-payable_<titleEventId>`, +3 s, 3 tries with backoff.
- `payable-due`: one per undue payable of a delivered shipment, +3 s.
- `settlement-run`: daily at cut-off + 1 min. Generates the day's runs; never twice (lock + unique). Tried again for half an hour when the TDS rule or the database cannot be read.
- `vendor-daily` (00:05): closes the bills of the day before and tells the vendors what to invoice.
- `vendor-sweeper`: every 15 min. Prices stuck `PENDING_PRICING` (attempts < 50), looks again at undue payables (every 6 hours each) and runs the exposure check.

No per-minute polling. No HTTP inside DB transactions (the title read happens before the pricing transaction).

## Speed and races

- **In-process p95 on 5434** (`VENDOR_P95=1`, `tests/integration/settlement.p95.db.test.ts`): every read ≤ 20 ms one at a time. With 10 in flight ≤ 68 ms; `/positions` 270–304 ms on the first burst.
- **Races are covered by the DB tests** (`settlement.db.test.ts`, `settlement.d84.db.test.ts`, Promise.all ×10):
  - term approve: one ACTIVE;
  - run generate: one run;
  - mark-paid: one payment, UTR reuse 409;
  - deduction applied once;
  - payable created once per title event;
  - delivery, part delivery and failed delivery against runs: no undelivered unit is ever paid;
  - an invoice check against a payout run: the GST of a payable is paid once;
  - a bank change against an approval: nothing goes to an unchecked account.

## Deploy checklist

1. Migration `20261231500000_vendor_d77_settlement`. It is on the private 5434 DB only; **Neon only with the owner's OK** (with the D-77 warehouse / order / quality migrations 430000 … 490000).
2. `pnpm db:seed` for the `settlements.*` permission keys (roles are made in the admin panel).
3. `.env` (in git on purpose; prod gets its own key):
   - `VENDOR_SERVICE_URL`, `VENDOR_SERVICE_PORT` (3020);
   - `VENDOR_PAYEE_KEYS=<kid>:<base64 32 bytes>` + `VENDOR_PAYEE_KID` (required when `APP_ENV=prod`). Rotate by adding a kid first;
   - `SETTLEMENT_CUTOFF_IST` (17:00), `SETTLEMENT_DUAL_CONTROL_PAISE` (₹5,00,000), `SETTLEMENT_EXPOSURE_CEILING_PAISE` (₹50,00,000).
4. Compose: the service block is in both `docker-compose.yml` and `infra/docker/compose.stack.yml` (384 MB, heap 256 MB, pool 5). The gateway gets `VENDOR_SERVICE_URL`. Prometheus target `vendor-service:3020`.
5. warehouse-service needs `VENDOR_SERVICE_URL` (K5 `sorLossValue`; if vendor-service is down, that tile reads "unavailable" and K5 still shows).
6. Notification rules: `settlement.exposure_alert.v1` (admin push) and `warehouse.sor_return_due.v1` (warehouse push) reuse the `warehouse.alert_raised` template. No new template migration.

### D-84 step 3 (daily bills, GST hold, TDS, bank check, returned payments)

1. Migrations `20261231680000` … `20261231690001` before the new code serves traffic.
2. **accounting-service first** (TDS rule), then vendor-service together with the vendor portal: the invoice upload now names daily bills, so an old portal cannot upload.
3. `ACCOUNTING_SERVICE_URL`, `SELLER_GSTIN`, `SELLER_LEGAL_NAME`, `SELLER_ADDRESS` for vendor-service. Without the GSTIN a bill cannot say whom to invoice.
4. **Two people** for payouts and bank changes, or payouts stop. Ask for every existing vendor account again, so that a second person checks it once.
5. Runs and payables still on hold because of an old period invoice are released by hand.

## D-79 vendor platform (built 2026-12-15, P0–P11)

**One vendor id.** `vendorId = WmsVendor.id = vendor_profiles.id = AdAdvertiser.vendorId`. VENDOR grants hold `scopeId = vendorId`. vendor-service owns identity data (names, GSTIN, PAN, signatory, licences, KYC, licence coverage). Every change emits a full `vendor.profile_updated.v1` snapshot; warehouse, ads and product apply the newest `version`. For a linked vendor, the admin edit screens show owned fields locked (`409 OWNED_BY_VENDOR_SERVICE`).

**Guard.** `vendor(perm)` / `vendorWrite(perm)` (60 writes/min per user):

- no grant → 403;
- unlinked advertiser → 403 `VENDOR_NOT_LINKED`;
- closed vendor → 403 `VENDOR_INACTIVE`;
- another vendor's record → 404 (repositories filter by `vendorId`).

No `/vendor/*` route takes a vendor id from the request (checked by `tests/unit/docs.test.ts`).

**Manual everywhere.** Every approve, upload and update is a person, with reason + audit + SoD. Examples: the KYC typer ≠ the approver (`409 SOD_VIOLATION`), licence verify, countersign, rows approved, PO decisions, liquidation proposals, day-180 execution. No outside providers:

- mobile OTP instead of Aadhaar;
- OTP-confirmed acceptance + countersign instead of eSign;
- typed KYC, no OCR;
- monthly registry-check tasks;
- the farmer phone shown after acknowledge, every reveal audited;
- `wa.me` links.

KYC files are kept even for incomplete applications (deleted only on the applicant's written request).

| Feature                                                                                   | Owner                                      | Portal ops           | Admin screens                                                          |
| ----------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------- | ---------------------------------------------------------------------- |
| profiles, coverage, sagas, tasks, backfill, master #16–20                                 | vendor-service `profiles`                  | 16–20                | Vendors, Setup queue, Tasks, Unlinked advertisers, Listing suspensions |
| onboarding (public `/vendor-applications`, 30 min HMAC session, 72 h resume link)         | `applications`                             | 21–35                | Applications (KYC entry ≠ decision), registry checks                   |
| agreements (OTP acceptance, countersign, PDF)                                             | `agreements`                               | 37–41                | Agreements                                                             |
| product info (CSV/XLSX upload, staff approve rows) + catalogue checks / corrections       | `product-info`, `catalogue`                | 42–46, 48–56         | Product info, Catalogue checks, Corrections                            |
| quotations, POs (= warehouse PROCUREMENT refill), papers, dispatch → ASN, three-way match | `procurement`                              | 57–68                | Quotes desk, Vendor POs, Rate cards; gate "Check vendor papers"        |
| stock views: consignments, inventory, expiry, damage + election, storage charges          | warehouse-service `vendorstock`            | 69–78, 87–90, 98–100 | Damage incidents, Dispositions, Storage charges                        |
| settlement views, daily bills, tax-invoice check (a mismatch holds only the GST)          | `settlement`                               | 79–86                | Daily bills, Vendor invoices                                           |
| demand (forecast, territory off-take, seasonal index, replenishment)                      | `insights` (rollups owned by `settlement`) | 91–97                | —                                                                      |
| reports, export jobs, schedules                                                           | `insights`                                 | 101–107              | —                                                                      |
| licences, scorecard, team (via auth, Last Vendor Admin)                                   | `profiles`, `scorecard`, `team`            | 108–116              | Licences, Scorecards                                                   |
| ads (unchanged logic, guard by vendor)                                                    | ads-service                                | 120–163              | (ads screens)                                                          |
| liquidation ladders, programmes → order-service promotions, day-180                       | `liquidation`                              | 164–183              | Ladders, Programmes, Day-180                                           |
| leads, reps, assisted orders, field app                                                   | call-service `bookings`                    | 117–119, 184–204     | Sales lead desk, Lead disputes, SLA board                              |
| dashboard (8 sections, 800 ms each, Redis 60 s) + search (≤ 5 per owner)                  | `insights`                                 | 15, 36               | —                                                                      |

Gateway: `/v1/vendor/*` → vendor-service; the narrower prefixes go to their owners. consignments / inventory / expiry / damage-incidents → warehouse, leads / reps / assisted-orders / field → call, and ads → ads-service. Not built (Future): #47 inbound email, #190 telephony webhook, #272. Warehouse rows #205–272 are mapped in [warehouse-api-audit.md](warehouse-api-audit.md).

### D-79 rules worth knowing

- **Invoice mismatch (changed by D-84):** only the GST of the bills on that invoice waits; no run is held any more. See _Daily bill_ and _GST hold_ above. A run and an invoice check of one vendor never interleave (shared advisory lock `vendor-invoice:<id>`).
- **Lapsed licence:** a category is uncovered when a required licence type has no verified, valid licence listing it. New quotations, POs and dispatches are refused with `409 LICENCE_NOT_COVERED`. Received stock stays sellable. A listing is suspended only when no active supplier covers it AND it has no sellable stock.
- **Forecast:** seasonal-naive with an 80 % band. Fewer than 52 weeks of sales → `INSUFFICIENT_DATA`. Territory cells under 25 farms → null. Accepting a replenishment suggestion creates a **draft** quotation (needs `vendor_portal.procurement` and a quotable rate, else `409 NO_RATE`).
- **Reports:** XLSX / PDF built by a job, kept 24 h, downloaded only through `GET /v1/vendor/reports/exports/:id/download` (authenticated stream, permission re-checked). Schedules (≤ 20 per vendor) go to portal members or the company email domain.

### D-79 jobs (same queue)

`saga-run`, `product-info-parse`, `report-export` (on demand) · `vendor-daily` 00:05 IST (coverage, abandoned drafts, agreement and licence reminders, quotation expiry) · `vendor-monthly` 1st 06:00 IST (registry tasks, scorecard rollup) · `vendor-insights` 02:30 IST (order geo from order-service, then sales rollups: 3 weeks + 2 months nightly, a full 156-week rebuild on Sundays or when empty, then replenishment suggestions) · `vendor-sweeper` also retries stuck exports, starts due schedules and expires files.

### D-79 speed and races (DB tests run at the End step)

- `tests/integration/vendor.p95.db.test.ts` (`VENDOR_P95=1`): every GET under `/vendor/` without a path parameter, taken from the Swagger spec. Fails at p95 > 200 ms or on any 5xx.
- `settlement.d84.db.test.ts`: bills, GST hold and release, returned payment, bank change, offers, and an invoice check vs a payout run.
- `insights.db.test.ts`: rollups, forecast, territory suppression, replenishment decisions, export isolation.
- `liquidation.db.test.ts`.
- auth-service `vendor-access.db.test.ts`: invite re-run sends one invitation; roll back + next run sends a new one; Last Vendor Admin race.
- warehouse `vendorstock.db.test.ts`: election race, cross-vendor 404.
- call-service `leads.db.test.ts`: last free slot race.
- Load (only on request, stack running): `pnpm --filter @farmx/vendor-service load` with `VENDOR_TOKEN`.

### D-79 deploy checklist

1. Migrations `20261231520000` … `20261231520901` (28 folders, D-79 P0–P10). They are written but **not applied anywhere**: the owner applies them to the local stack DB and the 5434 test DB at the End step. Neon only with the owner's OK. The single-statement `CONCURRENTLY` index files run outside a transaction.
2. `pnpm db:seed`: `vendor_portal.*`, `vendor_finance.*`, `vendor_leads.*`, `procurement.*`, `liquidation.*`, `leads.*` keys, the 4 fixed vendor roles and the `vendor.notice` template.
3. Backfill (`vendors.onboard`): `POST /v1/admin/vendors/backfill` with `{ "dryRun": true }` first, review it, then the real run. Every WmsVendor gets a profile. Advertisers link only on an exact single GSTIN match; the rest go to the Unlinked queue.
4. `.env` keys:
   - vendor-service: `VENDOR_APPLICATION_SECRET` (prod: its own value), `VENDOR_PORTAL_ORIGIN`, `ONBOARDING_OTP_DAILY_CAP`, `APPLICATION_ABANDON_DAYS`, `AGREEMENT_ACCEPT_DAYS`, `SETTLEMENT_INVOICE_TOLERANCE_PAISE`;
   - the upstream URLs `AUTH_`, `ADS_`, `CALL_`, `PRODUCT_`, `ORDER_` and `MEDIA_SERVICE_URL`;
   - auth-service: `VENDOR_PORTAL_ORIGIN` (cookie session allowlist).
5. A real email provider before vendor invites go out (auth still uses the console sender).
6. Spaces bucket privacy fix before real KYC files (dummy files only until then).
7. Lawyer check:
   - OTP-confirmed acceptance for agreements;
   - keeping incomplete or rejected KYC indefinitely (DPDP);
   - selling stock received before a licence lapsed.

### D-79 runbook

- **Saga stuck** (`NEEDS_ATTENTION`): Setup queue → Retry, or Roll back. Roll back undoes only what that saga created. The next approve gets a new run number, so it sends a new invite.
- **Forecast or demand looks empty:** check `vendor_demand_weeks` for the vendor. A Sunday run rebuilds everything; any day, the nightly job keeps the last 3 weeks fresh.
- **Export stuck in RUNNING:** the sweeper re-runs it after the stale window (3 tries, then FAILED). The vendor can request a new one (≤ 5 open).

## Future

- RazorpayX vendor payouts (NEFT / RTGS) and payout webhooks.
- TCS 52 (CA sign-off). TDS is counted per vendor record, not per PAN.
- Partial deductions (a run whose net would go ≤ 0 is skipped whole).
- RTV freight and debit-note deductions are entered manually.
- Commission GST basis needs CA sign-off.
- D-79: premium-slot dates on the dashboard ads card (`nextPremium` is empty), node fill % and cold flag in stock-by-node, report email bounces, emailing company-domain recipients who are not portal users (no send-to-address channel yet), dashboard cache busting by events (60 s TTL only), #47 / #190 / #272, the Android field app UI, SMS DLT templates, outside providers (Aadhaar, eSign, OCR, telephony).
