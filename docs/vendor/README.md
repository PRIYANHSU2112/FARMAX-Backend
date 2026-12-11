# vendor-service (:3020) — D-77 vendor settlement

vendor-service owns the vendor money side. Its first feature is `settlement` (Figma W19.04, .05, .07, .08 + vendor terms + payout accounts). It owns no stock and never reads warehouse tables. Facts come from warehouse events and internal reads:

- `warehouse.title_transferred.v1` / `warehouse.title_reversed.v1` → a payable per title event, priced after a read of `GET /internal/wms/title-events/:id`.
- `warehouse.vendor_charge_raised.v1` → a deduction (vendor-borne write-off, SOR storage).

Later vendor work lands here too: vendor master and onboarding, agreements, and the vendor portal routes `/v1/vendor/*`. None of it is built yet.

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
- **REVERSAL** payables are negative, pro-rata of the original payable. If the original is still pending, the reversal waits.
- **LOSS** payables come from SOR/JIT stock lost or damaged in FarmX custody, so the vendor is still paid. Their sum per node is warehouse D-76 K5 `sorLossValue`, read over `GET /internal/settlements/loss-totals`.
- **Deductions** (DED-):
  - Sources: event-raised (PENDING_APPROVAL), manual (DRAFT → submit), or from an approved reversal.
  - Approval: approver ≠ maker.
  - Applied whole in the next run: `APPROVED` → `APPLIED` with the `runId`, row-count checked.
- **Runs** (SET-): one per vendor per IST working day.
  - Generation: the cron runs at `SETTLEMENT_CUTOFF_IST` + 1 min, or manually for a past or present day. It takes an advisory lock on vendor + day and uses the unique (vendorId, runDate).
  - The run claims payables accrued before the cut-off plus approved deductions. Net ≤ 0 is skipped (`NET_NOT_POSITIVE`).
  - A rejected run keeps its day: its payables go back to `ACCRUED` and join the next day's run.
- **Approval:**
  - Approver ≠ submitter / generator.
  - Net ≥ `SETTLEMENT_DUAL_CONTROL_PAISE` → `PENDING_DUAL`: a second approver with `settlements.reverse` (Super Admin), ≠ the first.
- **Payout (manual):** finance pays from the bank, then records `mark-paid` with the UTR (unique), the paid time and proof. Payer ≠ approvers. RazorpayX payouts are Future.
- **Reversal** (REV-): Super Admin only (`settlements.reverse`), on a PAID run, up to its net minus earlier reversals. Approval (≠ raiser) creates an APPROVED deduction netted in the vendor's next run.
- **Statements** (VST-): immutable snapshot of payables, deductions and payments for a vendor and dates (≤ 92 days, not in the future). PDF and CSV (formula-injection safe).
- **Payout accounts:**
  - Stored encrypted: AES-256-GCM with a `kid` key set, `VENDOR_PAYEE_KEYS` / `VENDOR_PAYEE_KID`. Last 4 digits and IFSC are kept in clear.
  - Lists show a masked account. `GET …/payees/:vendorId` returns `configured: false` when none exists.
  - Change: refused while a run is in flight (409 `RUN_IN_FLIGHT`). Audited with masked values.
  - The full number is read only through `GET …/runs/:id/payee` (APPROVED run, `settlements.manage`, not by that run's approver, audited, `cache-control: no-store`).
- **Exposure** = payables accrued + in a run, not paid. At or above `SETTLEMENT_EXPOSURE_CEILING_PAISE`: `settlement.exposure_alert.v1` once per IST day (advisory lock + audit marker) → finance push (`settlements.approve`).
- **TDS 194Q / TCS:** `NOT_AVAILABLE` until CA sign-off.

## Screen → API (admin, `/v1/admin/settlements`)

| Screen                         | APIs                                                                                                                                                                                                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vendor Payouts overview / risk | `GET /kpis` (30 s cache), `GET /metrics?from&to` (D-76 #21 exposure, #47 K2 same-day payout, #48 lag), `GET /metrics/reversals` (#51, `settlements.reverse`)                                                                       |
| Vendor terms                   | `GET/POST /terms`, `GET/PATCH /terms/:id` (DRAFT), `POST /terms/:id/submit\|approve\|reject`                                                                                                                                       |
| W19.04 Payables                | `GET /payables?vendorId&status&from&to`, `GET /payables/:id` (snapshot + history), `POST /payables/:id/hold\|release` (money key)                                                                                                  |
| W19.07 Deductions              | `GET/POST /deductions`, `GET /deductions/:id`, `POST /deductions/:id/submit\|approve\|reject\|cancel`                                                                                                                              |
| W19.05 Runs                    | `GET /runs?vendorId&status&from&to`, `GET /runs/:id`, `POST /runs/generate {day?, vendorId?}`, `POST /runs/:id/submit\|approve\|reject\|hold\|release`, `POST /runs/:id/mark-paid {utr, paidAt, proofKey?}`, `GET /runs/:id/payee` |
| Reversals                      | `GET/POST /reversals`, `GET /reversals/:id`, `POST /reversals/:id/approve\|reject`                                                                                                                                                 |
| W19.08 Statements              | `GET/POST /statements`, `GET /statements/:id`, `GET /statements/:id/pdf`, `GET /statements/:id/export.csv`                                                                                                                         |
| Payout accounts                | `GET/PUT /payees/:vendorId` (`expectedVersion` once the vendor has one)                                                                                                                                                            |
| History tab                    | `GET /history/:id` (append-only audit)                                                                                                                                                                                             |

Every write takes an `Idempotency-Key`. Money writes require it (`hold`, `release`, `approve`, `mark-paid`, reversals). Versioned rows take `expectedVersion` (409 `VERSION_CONFLICT`). Reasons are 5–500 characters.

Permissions: `settlements.view` (reads), `settlements.manage` (maker, payer), `settlements.approve` (checker), `settlements.reverse` (dual control, reversals: Super Admin only), `settlements.export` (PDF/CSV).

Admin panel: `admin-panel/src/screens/defs/settlement.ts` (Finance › Vendor Payouts: overview, payouts, payables, deductions, vendor terms, statements, risk, reversals, payout accounts) plus 6 Approvals Inbox queues.

## Jobs (BullMQ queue `vendor-jobs`, IST)

- `price-payable`: one per title event, jobId `price-payable_<titleEventId>`, +3 s, 3 tries with backoff.
- `settlement-run`: daily at cut-off + 1 min. Generates the day's runs; never twice (lock + unique).
- `vendor-sweeper`: every 15 min. Prices stuck `PENDING_PRICING` (attempts < 50) and runs the exposure check.

No per-minute polling. No HTTP inside DB transactions (the title read happens before the pricing transaction).

## Speed and races

- **In-process p95 on 5434** (`VENDOR_P95=1`, `tests/integration/settlement.p95.db.test.ts`): every read ≤ 23 ms one at a time, ≤ 194 ms with 10 in flight.
- **Races are covered by the DB tests** (`settlement.db.test.ts`, Promise.all ×10):
  - term approve: one ACTIVE;
  - run generate: one run;
  - mark-paid: one payment, UTR reuse 409;
  - deduction applied once;
  - payable created once per title event.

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

## Future

- RazorpayX vendor payouts (NEFT / RTGS) and payout webhooks.
- TDS 194Q / TCS 52 (CA sign-off). Vendor tax-invoice match (FR-SET-07).
- Partial deductions (a run whose net would go ≤ 0 is skipped whole).
- Vendor portal `/v1/vendor/*` (payables, runs, statements) once one vendor identity links the auth VENDOR scope to `WmsVendor`.
- RTV freight and debit-note deductions are entered manually.
- Commission GST basis needs CA sign-off.
