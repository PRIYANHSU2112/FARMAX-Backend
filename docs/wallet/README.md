# Wallet & Reward Points — wallet-service (:3012, D-54)

A closed-loop customer wallet (money can only be spent on FarmX orders) and reward points, each
kept on its own **double-entry, append-only PostgreSQL ledger**. Redis never holds a balance.
Built in phases W1–W6 (plan: `~/.claude/plans/pasted-content-id-4f6a-deeply-analyze-serene-squirrel.md`).

| Decision                                            | Where                                    |
| --------------------------------------------------- | ---------------------------------------- |
| Wallet OR gateway for an order (never split)        | order-service `paymentMethod`            |
| No transfer, withdrawal or P2P (closed loop)        | no such API exists                       |
| Points earn on delivery only (`order.delivered.v1`) | F1 shipments must publish `netPaidPaise` |
| Only wallet-service writes `wallet_*` / `points_*`  | code boundary + DB roles (below)         |

## 1. App integration (screen → API)

All through the gateway (`/v1`), customer token. Money is **integer paise** everywhere; the
`…Paise` field is the truth, the rupee string is for display.

| Screen                                     | API                                                                                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Points & wallet header                     | `GET /wallet` (balance, `week.credits`, `week.changePercent`) + `GET /rewards` (points, ₹ value, expiring)                                               |
| Points Ledger tab                          | `GET /rewards/ledger?cursor&limit` (`availableAfter` = "Bal:")                                                                                           |
| Wallet Statement tab / Transaction History | `GET /wallet/transactions?category&from&to&cursor&limit`, chips: `GET /wallet/transactions/summary`                                                      |
| Add Money                                  | `GET /wallet/topups/options` → `POST /wallet/topups` (Idempotency-Key) → Razorpay → `POST /payments/{paymentId}/verify` → poll `GET /wallet/topups/{id}` |
| "Wallet Money Added!" modal                | `GET /wallet/topups/{id}` when `status = COMPLETED`: `paymentNo` (Transaction Ref), `balanceAfter`, `cashback.points`                                    |
| Convert →                                  | `POST /rewards/convert {points}` (Idempotency-Key)                                                                                                       |
| Download statement                         | `GET /wallet/statement?ledger=WALLET                                                                                                                     | POINTS&from=YYYY-MM-DD&to=YYYY-MM-DD` → PDF |
| Checkout "pay from wallet"                 | `POST /orders/checkout { …, paymentMethod: "WALLET" }` (409 `INSUFFICIENT_WALLET_BALANCE` / `WALLET_FROZEN`)                                             |

Rules for the app:

- **Every money POST needs an `Idempotency-Key`** (8–64 of `A-Z a-z 0-9 . _ : -`), one per user
  tap. On a timeout or `503 WALLET_BUSY`, retry with the **same** key: it never moves money twice.
  The same key with a different body is `422 IDEMPOTENCY_KEY_REUSED`.
- Never show a balance computed on the phone; always re-read `GET /wallet` after a change.
- Top-up `FAILED` means "that attempt failed, pay again" until `expiresAt`; `EXPIRED` is final
  (a late capture is still credited automatically).

## 2. Data model

| Table                                     | Purpose                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `wallet_accounts`                         | USER (one per customer, balance ≥ 0, ACTIVE / FROZEN) and 4 SYSTEM accounts (no running balance) |
| `wallet_journals` + `wallet_postings`     | one money movement = one journal, ≥ 2 postings summing to 0; append-only                         |
| `wallet_topups`                           | Add Money requests (↔ payment-service `Payment.purpose = WALLET_TOPUP`)                          |
| `points_accounts`                         | AVAILABLE / PENDING / DEBT buckets per customer + 4 SYSTEM accounts                              |
| `points_journals` + `points_postings`     | points movements, double-entry, append-only                                                      |
| `points_lots` + `points_lot_consumptions` | which points expire when; FIFO by expiry for spending, expiry, reversal                          |
| `wallet_adjustments`                      | staff credits / debits (two-person approval)                                                     |
| `wallet_settings`                         | all business rules (validated on read, changed only through the audited API)                     |
| `wallet_audit_log`                        | append-only staff actions                                                                        |
| `wallet_ledger_checks`                    | reconciliation findings (OPEN / RESOLVED)                                                        |

Journal kinds → statement chip: TOPUP → TOPUPS · ORDER_DEBIT → PURCHASES · REFUND_CREDIT → REFUNDS ·
POINTS_CONVERSION → REWARDS · adjustments by category (DAMAGE_CLAIM → REFUNDS, LOYALTY_BONUS →
REWARDS, others → ADJUSTMENTS).

## 3. How money stays right

**In the database (cannot be bypassed by code):**

- CHECKs: user balance ≥ 0, system balance = 0, amounts ≠ 0, points buckets ≥ 0, lots consistent.
- Triggers: journals / postings / audit append-only; a frozen account can't lose money; every user
  posting continues the balance chain (`balanceAfter = previous + amount = account balance`);
  at COMMIT every journal sums to 0 and every balance / bucket equals the SUM of its postings.
- Unique keys: one journal per idempotency key (`topup:<id>`, `pay:<paymentId>`,
  `refund:<refundId>`, `convert:<user>:<key>`, `adj:<id>`, `earn:<orderId>`, `reverse:<refundId>`).
- Adjustments: approver ≠ requester (CHECK), decided rows are final (trigger).

**In the service:**

- A balance changes only through one conditional `UPDATE … WHERE balance + Δ ≥ 0 AND status = ACTIVE`
  under the row lock (credits always land, even when frozen).
- The journal key is claimed first (`INSERT … ON CONFLICT DO NOTHING`); a concurrent duplicate
  waits and then replays the winner.
- Lock order is always **points account → wallet account** (conversion, top-up cashback).
- `lock_timeout = 3 s`; a lock or pool wait becomes `503 WALLET_BUSY` (safe to retry).
- Inside a transaction every read uses that transaction (a pool read there deadlocked the pool
  under load — found and fixed in W6).
- Side effects (events) go through the transactional outbox; consumed events are de-duplicated by
  the inbox AND by the business keys.

## 4. Events

Published: `wallet.transaction_posted.v1`, `points.transaction_posted.v1`, `points.expiring_soon.v1`.
Consumed (queue `wallet-service.events`): `payment.topup_captured|failed|expired.v1`,
`payment.refund_processed.v1` (points reversal), `order.delivered.v1` (points earn).
payment-service publishes top-up outcomes only as `payment.topup_*`; wallet-paid orders use the
normal `payment.captured.v1` (`method: "wallet"`). Details: `docs/event-contracts.md`.

## 5. Jobs (BullMQ queue `wallet-jobs`)

| Job               | Every  | Does                                                                     |
| ----------------- | ------ | ------------------------------------------------------------------------ |
| `topup-reconcile` | 60 s   | open top-ups > 2 min, least recently checked first → payment live status |
| `cashback-sweep`  | 10 min | completed top-ups whose cashback points are not granted                  |
| `points-mature`   | 15 min | PENDING lots past their hold → AVAILABLE                                 |
| `points-expire`   | 60 min | AVAILABLE lots past expiry → EXPIRE                                      |
| `points-notice`   | 24 h   | lots expiring within the notice window → `points.expiring_soon.v1`       |
| `ledger-check`    | 15 min | re-derives every balance from postings / lots / top-ups → findings       |

## 6. Staff console (`/v1/admin/wallet`, permissions `wallet.view|adjust|approve|configure`)

Wallets and detail, journals, freeze / unfreeze (reason, audited), adjustments (request →
**another person** approves or rejects), rules (`PUT /settings/{key}` with reason, audited),
ledger checks (`GET`, `POST /run`). New permissions need `pnpm db:seed` on each database.

**For accounting-service** (service token, not in Swagger, D-84): `GET /internal/wallet/accounting/entries` (converted points
and corrections by staff, in change order) and `/totals?at=` (all wallets and open points on a day, for the monthly comparison).
Top-ups, order payments and refunds reach the books from payment-service, so they are left out here.

## 7. Deploy checklist

1. `pnpm db:deploy` with the **owner** URL (migrations `20261203…`–`20261207…`, for D-84 also `20261231720004`).
2. `pnpm db:seed` (permissions `wallet.*`).
3. `psql "$OWNER_DATABASE_URL" -v ON_ERROR_STOP=1 -v wallet_password=… -v app_password=… -f infra/sql/wallet-roles.sql`
   — re-run after every migration. Then give wallet-service `DATABASE_URL` = `farmx_wallet`, every
   other service `farmx_app`; the migrate job keeps the owner URL.
4. `WALLET_SERVICE_URL` for payment-service and order-service, `PAYMENT_SERVICE_URL` +
   `INTERNAL_SERVICE_TOKEN` for wallet-service, `EVENTS_ENABLED` / `JOBS_ENABLED` on.
5. Smoke: `GET /v1/wallet-service/health/ready`, then `POST /v1/admin/wallet/ledger-checks/run` → `open: 0`.

## 8. Runbook

| Symptom                                 | Check / action                                                                                                                                                  |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ledger check OPEN finding               | Never edit a ledger row. Find the cause (`wallet_audit_log`, journals by `refId`), correct with an approved adjustment or a REVERSAL; the next run resolves it. |
| Customer paid, top-up still PENDING     | `GET /v1/wallet/topups/{id}` (live check) or wait for `topup-reconcile`; payment-service `POST /v1/admin/payments/{id}/reconcile`.                              |
| Many `503 WALLET_BUSY`                  | One wallet is hot (expected for bursts on one account) or the DB pool is exhausted: check pool size and slow queries. Clients retry with the same key.          |
| Wallet checkout payment PENDING         | wallet-service unreachable at checkout; payment-service reconcile settles it (never debits after the window).                                                   |
| Points not earned for a delivered order | `order.delivered.v1` must carry `netPaidPaise`; look for the lot `(ORDER, orderId)`.                                                                            |
| Customer disputes a charge              | Freeze the wallet (debits stop, credits land), investigate, adjust with approval, unfreeze.                                                                     |

## 9. Membership tiers + Refer & Earn (D-71, built 2026-12-05, OFF until M6)

Both programmes ship **switched off**: `membershipLaunched=false` → `GET /v1/membership/status`
answers `{status:"NOT_AVAILABLE"}`; `referralEnabled=false` → `/v1/referrals/me` NOT_AVAILABLE and
claims `422 PROGRAM_OFF`. Turning them on is M6 (needs the business inputs + a separate OK).

**Screens → API**

| Screen                             | API                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| C-16b Membership card / progress   | `GET /v1/membership/status` (tier, benefits with `availability` LIVE / COMING_SOON, next tier, spend)                    |
| Lapse modal "Remind me"            | `lapseWarning` in status · `POST /v1/membership/lapse-reminder`                                                          |
| Refer & Earn card + share          | `GET /v1/referrals/me` (code `FARMX-<NAME>-<digits>`, shareText / shareUrl, reward, stats)                               |
| My referrals                       | `GET /v1/referrals/me/list?cursor&limit`                                                                                 |
| Sign-up "Have a referral code?"    | `POST /v1/referrals/claim` + `Idempotency-Key` (5 / min per user)                                                        |
| Admin programmes (maker ≠ checker) | `/v1/admin/membership/programs` list (`?status=`) / get / POST / PUT (If-Match) / discard / publish                      |
| Admin members                      | `/v1/admin/membership/accounts`, `/accounts/{userId}`, `/stats`, `POST`/`GET /backfill`                                  |
| Admin referrals                    | `/v1/admin/referrals` list (optional from/to) / get / approve / reject · `/stats?from&to` · `POST /codes/{code}/disable` |

**Admin panel (D-72 P4, 2026-12-08):** sidebar _Loyalty & Membership_ → **Programmes** `/loyalty`
(draft, edit, publish by a second admin, discard; Tiers tab), **Members** `/loyalty/members` (tier /
status filters, KPIs, tier mix, launch backfill card + "Run launch backfill"; drawer: spend, amount
still needed to keep the tier, Tier history and Benefit use tabs), **Referrals** `/loyalty/referrals`
(KPIs for the picked days, status mix, referrer picker by name / phone, Approve, Reject, Disable
code — cannot be undone), **Points Ledger**, **Rules** (wallet settings). The Approvals inbox counts
"Referrals on hold" and "Membership programme to publish". Every `…Paise` / `…Bp` input shows what
the number means (`50000000` → `= ₹5,00,000.00`, `200` → `= 2 %`), also for per-key settings.

**Admin read speed:** list order matches an index — referrals `(createdAt, id)` (status /
referrer filters use their own indexes), members `(tierCode, id)` / `(status, id)`; a referral page
reads its codes in one `id IN` query; the member detail runs its 4 reads in parallel; membership
stats no longer counts all order facts. On a scratch copy with 50k members, 20k referrals and 200k
facts every admin query runs on its index in ≤ 3 ms (EXPLAIN ANALYZE), except the stats group-by
over all members (~15–30 ms; grows with members, see the `shortcut:` note in the repository).

Benefits stay COMING_SOON (and are never promised in a notification) until each benefit's owner
service builds it; `usage` and `refereeOffer` are NOT_AVAILABLE. Programme rules are versioned
rows: one DRAFT at a time, PUBLISHED versions are immutable (DB triggers), a scheduled version
takes over at `effectiveFrom`.

**How it stays right:** spend comes from `membership_order_facts` (one row per delivered order,
refunds as their own rows, order-independent: `counted = net − max(0, refunds − refundedAtDelivery)`),
12 IST calendar months back, settled only after the points hold. The account row is locked and
updated with a version check; history keys are `<userId>:v<version>` so replays never double.
Referral reward = a REFERRAL points lot, PENDING until the referee's order `settlesAt`: a refund
before that claws it back (REVERSED); after maturing the points are the referrer's. Flags
(same device / GSTIN / PAN) and the monthly cap (counted under the referrer's points lock) put a
referral ON_HOLD for a person to approve. Phone HMAC (`REFERRAL_HASH_KEYS`, key ids, rotation =
prepend a key) blocks a second claim from the same SIM even after account deletion.

**Events:** queue `wallet-service.loyalty` consumes `order.delivered.v1`,
`payment.refund_processed.v1`, `user.deleted.v1` (membership step, then referral step, one
transaction). Publishes `membership.tier_changed.v1` (`silent` before launch / backfill),
`membership.lapse_warning.v1`, `referral.status_changed.v1` → notification-service (PROMO /
ACCOUNT templates, migration `20261231200400_notification_membership`).

**Jobs:** `membership-evaluate|review|remind` every 15 min, `membership-notice` 09:00 IST,
`referral-expire` 02:00 IST, `membership-backfill` on demand (resumable at its cursor).

**Hidden reads it calls** (`INTERNAL_SERVICE_TOKEN`): order-service `/internal/orders/loyalty-facts`
(backfill) and `/users/{id}/order-history`; auth-service `/internal/users/{id}/risk` and
`/contact`; farm-service `/internal/farms/owners/{userId}/identity`. One retry, 3 s timeout,
503 when down.

**Deploy (each environment):**

1. `pnpm db:deploy` — migrations `20261231200000`…`20261231200400` (enum values, membership,
   referrals, notification templates), D-72 `20261231210000`…`20261231210400` and the admin-read
   indexes `20261231220000`…`20261231220020` (one `CREATE INDEX CONCURRENTLY` each). Then re-run `infra/sql/wallet-roles.sql` (it now grants
   `membership_*`, `referrals`, `referral_codes` to `farmx_wallet` only).
2. Env for wallet-service: `ORDER_SERVICE_URL`, `FARM_SERVICE_URL`, `AUTH_SERVICE_URL`,
   `REFERRAL_SHARE_BASE_URL`, `REFERRAL_HASH_KEYS` (`<kid>:<64 hex>`; production gets its own key,
   never the dev one in `.env`).
3. Gateway already routes `/v1/membership`, `/v1/referrals`, `/v1/admin/membership`,
   `/v1/admin/referrals` to wallet-service.
4. Launch (M6, not done): publish a programme (maker + a different checker), run
   `POST /v1/admin/membership/backfill`, wait for `DONE`, then set `membershipLaunched=true`;
   for referrals set `referralMinOrderPaise > 0` first (enabling is refused at 0), then
   `referralEnabled=true`.

**Tests:** `tests/unit/membership.test.ts`, `referrals.test.ts` (rules + DB guard tables);
`tests/integration/membership.db.test.ts` (R1–R6, R14, R17–R19, R21) and `referrals.db.test.ts`
(R7–R13, R16, R20, expiry, code disable, admin list / stats, approve ×10 and disable-vs-claims
races) against real Postgres; `membership.db.test.ts` also covers publish ×10 and the admin reads.
Load scenarios S5 (customer) and S6 (`ONLY=S6`, admin reads, needs `ADMIN_TOKEN`) in
`scripts/load.ts`, target p95 ≤ 50 ms. S6 on the developer PC (2026-12-08, 270k scratch rows,
20 in flight): p95 924 ms, all 200; sequential through the gateway p50 34–42 ms. The PC was out of
memory, as in the 2026-11-21 run (p95 ≈ 0.4 s), so re-run S6 on the server before calling the target
met.

## 10. Verified (2026-11-21)

Load test `services/wallet-service/scripts/load.ts` (local, dev mode, 10 customers): 50 parallel
top-ups (cashback granted exactly once per customer), 400 reads (p95 ≈ 0.4 s), 300 parallel debits
on one wallet that could pay 100 → exactly 100 paid, the rest `INSUFFICIENT_BALANCE` or
`503 WALLET_BUSY`, balance exact; debits racing conversions; ledger check 0 findings. The full
wallet-service test suite also passes when connected as the least-privileged `farmx_wallet` role.
