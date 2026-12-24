# Ads — ads-service :3019 (D-73)

Vendors book ad slots in the farmer app, pay from an ad wallet or by Razorpay, and see results.
FarmX staff authorise and check every ad, run the money (credits, wallet refunds, GST documents) and
watch revenue and health. Source: `Documents/FarmX_Ad_Campaign_Management_Guide.pdf` and
Consolidated Requirements §16 (FR-ADS-01…19). Decisions: `docs/decisions.md` D-73.

- **Routes:** vendor `/v1/vendor/ads/*`, farmer app `/v1/ads/*`, admin `/v1/admin/ads/*`, health
  `/v1/ads-service/health`. Swagger: gateway `/api-docs` (tags "Vendor Ads", "Farmer Ads", "Admin Ads …").
- **Tables:** `ad_*` in `packages/database/prisma/schema/ads/`. Money is integer paise in the DB and
  decimal rupee strings in the API.
- **Not in R1** (set by the requirements or the user): sealed-bid auctions (R2; the readiness count
  is built), category exclusivity and bundles (R1.1), P7 WhatsApp / push (R1.1), the vendor portal
  wiring (later, the op names already match), a Telugu layer.

## Screen → API

### Admin panel (Engagement › Ads)

| Page                                     | APIs                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review Queue `/ads/review`               | `GET /review-queue?gate=` · `GET /bookings/:id/review` · `POST /bookings/:id/{authorize, reject, approve-content, return, send-to-clinical, clinical-approve, clinical-return}` |
| Ad Bookings `/ads`                       | `GET /bookings` · `GET /bookings/stats?from=&to=` · `GET /bookings/:id` · `POST /bookings/:id/{pause, resume}` · Request credit → `POST /adjustments` · `GET /invoices/:id/pdf` |
| Credits & Refunds `/ads/adjustments`     | `GET /adjustments` · `GET /adjustments/:id` · `POST /adjustments/:id/{approve, reject, mark-paid, cancel}`                                                                      |
| Advertisers `/ads/advertisers`           | `GET/POST /advertisers` · `GET/PATCH /advertisers/:id` (suspend, KYC, close)                                                                                                    |
| Placements `/ads/placements`             | `GET /placements` · `PATCH /placements/:code`                                                                                                                                   |
| Rate Cards `/ads/rate-cards`             | `GET/POST /rate-cards` · `GET/PATCH /rate-cards/:id` · `POST /rate-cards/:id/{approve, reject, withdraw}`                                                                       |
| Banned & Claim Words `/ads/review-words` | `GET/POST /review-terms` · `DELETE /review-terms/:id`                                                                                                                           |
| Ad Wallets `/ads/wallets`                | `GET /wallets` · `GET /wallets/stats?from=&to=` · `GET /wallets/:advertiserId/ledger` · `GET /invoices?from=&to=` · `GET /invoices/export.csv?from=&to=` (GST register)         |
| Ad Results `/ads/results`                | `GET /results?from=&to=`                                                                                                                                                        |
| Ad Revenue `/ads/revenue`                | `GET /insights/revenue?from=&to=` (cached 60 s)                                                                                                                                 |
| Ad Health `/ads/health`                  | `GET /insights/health?from=&to=&placementCode=&objective=` (cached 60 s)                                                                                                        |

Approvals Inbox: Ads to authorise, Ad content to check, Clinical ad reviews, Ad credits & refunds.

### Vendor (V-15…V-21, VENDOR token, `vendor_ads.view` / `vendor_ads.manage`)

| Screen                             | APIs                                                                                                                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ads home                           | `GET /overview` (spend, counts, wallet, runway, next open P1 / P5 dates)                                                                                                                                |
| Book: objective, product, audience | `GET /objectives` · `GET /eligible-products` · `GET /territories` · `GET /audiences/recent` · `POST /audience/estimate`                                                                                 |
| Book: seats and fare               | `GET /placements` · `GET /placements/:code/calendar?month=` · `POST /fare-quote`                                                                                                                        |
| Book: draft → hold → pay           | `POST /bookings` · `PATCH /bookings/:id` · `DELETE /bookings/:id` · `POST /bookings/:id/hold` · `GET /bookings/:id/{destinations, review}` · `POST /bookings/:id/pay` · `POST /bookings/:id/pay/verify` |
| After pay                          | `POST /bookings/:id/resubmit` · `GET /bookings/:id/refund-quote` · `POST /bookings/:id/{cancel, change-dates, make-good}` · `GET /invoices/:id/pdf`                                                     |
| Studio                             | `GET /creatives/templates` · `GET/PUT /brand-kit` · `GET/POST /creatives` · `GET/PUT /creatives/:id` · `POST /creatives/:id/precheck` · `PUT /creatives/:id/renditions`                                 |
| Campaigns, wallet                  | `GET /campaigns` · `GET /campaigns/:id` · `GET /wallet` · `GET /wallet/ledger` · `POST /wallet/topups` · `POST /wallet/topups/:id/verify`                                                               |
| Performance                        | `GET /performance/{summary, funnel, by-territory}?from=&to=` · `GET /performance/export?format=xlsx\|pdf` · `GET/POST /report-schedules` · `DELETE /report-schedules/:id`                               |

Cells under 25 farms are hidden (shown as "fewer than 25"), in estimates and in reports.

### Farmer app (CUSTOMER token)

`GET /v1/ads/serve?placement=&categoryId=&limit=` → ads for the caller's farm and
`POST /v1/ads/events` (≤ 50 events). The home feed's `SPONSORED_HERO` section (user-service) calls
`/internal/ads/serve` for P1; the app calls P2–P6 directly.

## App guide (farmer app)

- **Sponsored tag:** always draw `sponsoredLabel` on the ad. Draw the live chip (name, pack, price)
  from `chip` over the image; the server never bakes prices into the image.
- **Where ads never show:** consult, prescription, COA and checkout screens. P6 only in the
  clearance zone.
- **Viewability:** send `IMPRESSION` only when ≥ 50 % of the ad is visible for ≥ 1 s. `CLICK` on
  tap, `ADD_TO_CART` when the product goes into the cart from the ad's destination.
- **Each event:** a new `eventId` (UUID), the `serveToken` of that ad and the time it happened.
  Batch up to 50 per call. Duplicates are counted once; more than 3 views a day per farm and ad are
  not counted.
- **Offline:** keep events and send them when online, at most 7 days late. Send queued events
  before checkout, so the order is credited to the ad.
- **Opt-out:** the existing `PERSONALIZED_OFFERS` consent. Off → no ads served.

## Jobs (BullMQ queue `ads-jobs`, worker concurrency 1)

| Job                         | When                           | What                                                                               |
| --------------------------- | ------------------------------ | ---------------------------------------------------------------------------------- |
| hold-expire / hold-expiring | at the hold end / 3 min before | free the seats (no-op if paid) / tell the vendor                                   |
| payment-expire              | payment `expiresAt` + 2 min    | live status check, then release                                                    |
| refund-fallback             | after a refused source refund  | close it in payment-service, then wallet cash                                      |
| review-sla                  | at `slaDueAt` (working time)   | breach alert, once per gate                                                        |
| auto-release                | 24 h before the start          | still in review → RELEASED, 100 % to the wallet                                    |
| settle                      | last day + 7 days              | freeze results, under-delivery → CREDIT request                                    |
| attribute-order             | on `order.confirmed.v1`        | credit the order to the last tap / lead                                            |
| ads-sweeper                 | every 15 min                   | safety net for all of the above + due report schedules                             |
| ads-day-open                | 00:05 IST                      | farm counts, SCHEDULED → LIVE, conditions, licence reminders                       |
| ads-day-close               | 23:55 IST                      | stopped minutes per cause, ≥ 12 h credits, revenue, LIVE → COMPLETED               |
| ads-retention               | 02:30 IST                      | farm rows older than 180 days → farm-free cells (whole booking-days per statement) |

Every job has a deterministic id and a status guard: late or double firing does nothing.

## Runbook

- **A booking looks stuck** (HELD past its time, payment PENDING, review overdue): the sweeper runs
  every 15 min. Check the `ads-jobs` queue and the service log for the booking id.
- **Wallet gap:** Ad Wallets KPI "Ledger gap (should be 0)" compares each wallet with its last
  ledger entry. Not 0 → stop money moves for that advertiser and check `ad_wallet_entries`
  (append-only, never edit).
- **Refund to card refused:** the refund ends `CLOSED` in payment-service and the money goes to
  wallet cash (reason `SOURCE_REFUND_FAILED`); nothing to do. A wallet refund to a bank is a
  Credits & Refunds request: Finance pays by transfer and marks it paid with the UTR.
- **Ad stopped:** Ad Bookings → Why paused. STOCK_OUT, LICENCE, CREATIVE, PLACEMENT, AUDIENCE clear
  themselves; ADMIN and RECALL only by Resume ad.
- **Under-delivery:** settle raises a CREDIT request (system); Finance approves it, or the vendor
  picks make-good days.
- **Speed:** `pnpm --filter @farmx/ads-service load` (see `scripts/load.ts`) against a running
  stack; the DB test "hot reads stay fast with volume" checks the same targets in-process.

## Money for the books (D-84)

- **What a booking takes from the wallet:** the cash first, and only then the bonus, just enough to cover the rest. A card or
  UPI payment uses a bonus only when no paid money is left. `GET /bookings/:id/review` gives both totals (`money`, `byCard`).
- **GST at the top-up** (`gstOnTopUp` on the rate card, **off**): the GST inside a top-up is charged at once with a receipt
  voucher (`RECEIPT_VOUCHER`). A booking paid from that money is not taxed again: its invoice shows `gstPaidBefore`, and a
  credit note gives it back to the wallet as GST already paid. A wallet refund issues a `REFUND_VOUCHER`. Switch it on only on the
  word of the accountant, with a new rate card (two people).
- **For accounting-service** (service token, not in Swagger): `/internal/ads/accounting/{invoices, payments, refunds, payouts,
bookings, wallets}` in change order, and `/invoices/:id/file`. Income is the value of each delivered day, so a closed day changes
  its booking's `updatedAt`.

## Deploy checklist

0. D-84: migrations `20261231710000` to `20261231710006` before the new code runs.
1. Migrations `20261231210500_ads_service` … `20261231211310_ad_seats_day_idx` (ads, payment ADS
   purpose, notification templates, user-service home feed, indexes) → `pnpm db:deploy`.
2. `pnpm db:seed` (permissions `ads.*`, `vendor_ads.*`; placements P1–P7 and the first rate card come
   with the migration).
3. Env in Dokploy: `ADS_SERVICE_URL` (gateway, user-service home feed), `ADS_SERVE_KEYS`
   (`kid:secret`, secret ≥ 32 chars, new value for production) and `ADS_SERVE_KID` (must be in the
   list), `ADS_SUPPORT_TOPICS` (default `ADS`), `INTERNAL_SERVICE_TOKEN`.
4. Compose: `mem_limit: 384m`, `NODE_OPTIONS=--max-old-space-size=256`, `DB_POOL_SIZE=5` (both
   compose files).
5. Admin: create the support topic `ADS` for VENDOR users; give Ad Ops, content reviewers, the
   Clinical Lead and Finance their roles (the reviewer, Clinical Lead and approver must be
   different people).
6. Check: `/v1/ads-service/health`, the Ads pages open, a test booking reaches the Review Queue.

**Owner or CA to confirm** (built with defaults): revenue per delivered slot-day; GST on top-ups and
bonus; serving per depot; the 12-hour credit rule; make-good vs credit; platform-side pause causes
(PLACEMENT, ADMIN, AUDIENCE); review hours Mon–Sat 09:30–18:30 IST; Clinical SLA 1 working day;
DPDP review of segment counts.
