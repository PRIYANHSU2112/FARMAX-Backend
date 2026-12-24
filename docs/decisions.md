# Decision Log

Every architecture decision is recorded here with its date, the reason for it, and what it costs.
A decision is never edited away. If it changes, add a new entry that **supersedes** the old one and
mark the old one. Details live in the linked plans.

| #    | Date       | Decision                                                                            | Status                              |
| ---- | ---------- | ----------------------------------------------------------------------------------- | ----------------------------------- |
| D-01 | 2026-11-04 | Node 24 LTS, TypeScript strict, ESM                                                 | Active                              |
| D-02 | 2026-11-04 | pnpm workspaces + Turborepo                                                         | Active                              |
| D-03 | 2026-11-04 | Fastify · Awilix · Prisma · Joi · Pino                                              | Active                              |
| D-04 | 2026-11-04 | Docker Compose only, no Kubernetes                                                  | Active                              |
| D-05 | 2026-11-04 | Redis, RabbitMQ and BullMQ each get one job                                         | Active                              |
| D-06 | 2026-11-04 | Single shared database `farmx_db`                                                   | **Superseded by D-08**              |
| D-07 | 2026-11-10 | Microservices, modular inside                                                       | Active                              |
| D-08 | 2026-11-10 | One Postgres instance, one database per service                                     | **Superseded by D-21**              |
| D-09 | 2026-11-10 | Shared code in 3 packages: common, infra, tooling (source-only)                     | Amended by D-21 (+ database)        |
| D-10 | 2026-11-10 | Local Postgres in Docker only (Neon removed)                                        | Active                              |
| D-11 | 2026-11-10 | One `users` table for every persona                                                 | Active                              |
| D-12 | 2026-11-10 | Fixed permissions in code, dynamic roles in the DB                                  | Active                              |
| D-13 | 2026-11-10 | Short access tokens + rotating refresh tokens + Redis revocation                    | Active                              |
| D-14 | 2026-11-10 | OTPs and rate limits in Redis, not Postgres                                         | Active                              |
| D-15 | 2026-11-10 | Audit tables are append-only at DB level                                            | Active                              |
| D-16 | 2026-11-11 | `User` owned by the `users` module; no cross-module FKs                             | Active                              |
| D-17 | 2026-11-11 | One `admin_audit_log` owned by the `audit` module                                   | Active                              |
| D-18 | 2026-11-11 | Admin APIs fail closed; permission checks use GLOBAL scope only for now             | Active (temporary)                  |
| D-19 | 2026-11-11 | Per-service `.env` overrides the root `.env`                                        | **Superseded by D-21**              |
| D-20 | 2026-11-11 | Event contracts are producer-owned, versioned and secret-free                       | Active                              |
| D-21 | 2026-11-11 | One shared database in `@farmx/database`; `features/` service layout                | Active                              |
| D-22 | 2026-11-13 | Each service owning admin writes keeps its own append-only audit table              | Active                              |
| D-23 | 2026-11-13 | Non-auth services check permissions via auth's Redis cache + internal fallback      | Active                              |
| D-24 | 2026-11-13 | PAN app-encrypted + HMAC lookup; Aadhaar never stored                               | Active                              |
| D-25 | 2026-11-13 | Farm ID format, per-territory/type serial, immutable                                | Active                              |
| D-26 | 2026-11-13 | Territories and pin → node live in farm-service until logistics-service             | Active (interim)                    |
| D-27 | 2026-11-13 | `/internal/*` is never routed by the gateway                                        | Active                              |
| D-28 | 2026-11-14 | Category tree = adjacency list + materialized path, cached whole                    | Active                              |
| D-29 | 2026-11-14 | ONE Swagger UI for all services, merged at the gateway                              | Active                              |
| D-30 | 2026-11-14 | MFA is opt-in by default (`MFA_ENFORCED=false`)                                     | Active (revisit before prod)        |
| D-31 | 2026-11-17 | Promotions engine in order-service: integer-paise waterfall, event-fed projections  | Active                              |
| D-32 | 2026-11-19 | Cart: row lock + one-statement writes, guest token, version-bound checkout          | Active                              |
| D-33 | 2026-11-20 | inventory-service :3008: central warehouse × variant stock, DB-guarded reservations | Active (amended by D-36)            |
| D-34 | 2026-11-20 | Admin-confirmed orders; status separate from payment / stock / refund status        | Active (supersedes FR-ORD-01 names) |
| D-35 | 2026-11-20 | Prepaid before review: admin confirms only PAID + COMMITTED orders                  | Active                              |
| D-36 | 2026-11-20 | Reservation timing: ACTIVE (payment window) → COMMITTED → ISSUED at dispatch        | Active                              |
| D-37 | 2026-11-20 | payment-service :3009 (Razorpay + Mock providers) owns payments and refunds         | Active                              |
| D-38 | 2026-11-20 | Side effects via outbox events + BullMQ; never synchronous notifications            | Active                              |
| D-39 | 2026-11-20 | One shipment per warehouse; OTP-verified delivery; derived order delivery           | Planned (F1)                        |
| D-40 | 2026-11-20 | Delivery OTP policy: hashed + encrypted, TTL, attempt lock, resend cap              | Planned (F1)                        |
| D-41 | 2026-11-20 | New permissions `orders.confirm`, `orders.configure`                                | Active                              |
| D-42 | 2026-11-20 | Deferred: shipments, notification/invoice services, returns, wallet, NEFT           | Deferred (wallet: superseded D-54)  |
| D-43 | 2026-11-20 | Unpaid by payment due time → order FAILED (distinct from CANCELLED / REJECTED)      | Active                              |
| D-44 | 2026-11-20 | Late / racing payments: recovery commit; terminal orders never revived → refund     | Active                              |
| D-45 | 2026-11-20 | Refund decision (order) and refund execution (payment) are separate lifecycles      | Active                              |

---

### D-01 · Node 24 LTS, TypeScript strict, ESM

Current LTS; strict mode catches bugs early. This machine runs 22.20, so `engines` stays `>=22.12`
until Node is upgraded. TypeScript is pinned to `~6.0` because typescript-eslint supports `<6.1`.
[00](../implementation-plan/00-scope-and-decisions.md)

### D-02 · pnpm workspaces + Turborepo

Fast installs and a version catalog in `pnpm-workspace.yaml`. Turbo runs affected-only tasks.
Shared packages are source-only, so Turbo uses a `transit` task for correct cache invalidation.

### D-03 · Fastify · Awilix · Prisma · Joi · Pino

- **Fastify:** plugin encapsulation and first-party plugins.
- **Awilix:** dependency injection without decorators.
- **Prisma 7:** driver adapter `@prisma/adapter-pg`; client generated into each service.
- **Joi:** validation, a fixed part of the stack.
- **Pino:** JSON logs to stdout.

### D-04 · Docker Compose only, no Kubernetes

One developer; Kubernetes is too much operational overhead. `infra/docker/compose.yml` runs locally
and `compose.prod.yml` overrides it for production. Services run on the host during development.

### D-05 · Redis, RabbitMQ and BullMQ each get one job

| Tool                                 | Job                                           |
| ------------------------------------ | --------------------------------------------- |
| RabbitMQ `events`                    | Cross-service facts, through outbox and inbox |
| BullMQ on `redis-queue` (noeviction) | Jobs owned by one service                     |
| `redis-cache` (LRU)                  | Flags, OTPs, rate limits, caches              |

Redis pub/sub is never used for domain events. [02](../implementation-plan/02-messaging-responsibilities.md)

### D-06 · Single shared database `farmx_db` — superseded by D-08

This gave simple joins, but it coupled the services' schemas and migrations.

### D-07 · Microservices, modular inside

Services deploy independently and talk only over internal HTTP or events. Inside a service, code is
split into modules that call each other only through `modules/<name>/index.ts`; the ESLint rule
`farmx/module-boundaries` enforces this. A module can later be extracted into its own service
without a rewrite. [05](../implementation-plan/05-modular-monolith.md)

### D-08 · One Postgres instance, one database per service — superseded by D-21

- **Why:** services stay autonomous and migrate independently, while running one instance keeps
  operating costs low.
- **How:** each service has its own Prisma client, schema and migrations, and never reads another
  service's tables. It uses HTTP or an event-fed read model instead.
- **Fallback:** if a hosting plan allows only one database, use one schema per service.

[06](../implementation-plan/06-single-shared-database.md)

### D-09 · Shared code in 3 packages: common, infra, tooling

The earlier 13 small packages were merged into `@farmx/common`, `@farmx/infra` and the tooling
packages.

- **No build step for shared packages:** their `exports` point at `.ts` files, and dev runs on tsx.
- **Services bundle them:** with tsup, keeping third-party dependencies external. Each service must
  therefore declare those dependencies itself; the tsup config computes the list.

### D-10 · Local Postgres in Docker only

Neon files and dependencies were removed so that dev, test and CI use the same Postgres 17 image.
Production hosting is decided later.

### D-11 · One `users` table for every persona

Staff, customers, vendors and logistics partners are all rows in `users`, distinguished by a
`userType` column. One login implementation; one person can hold several roles. Persona-specific
profiles, such as farm profiles, belong to future services.

### D-12 · Fixed permissions in code, dynamic roles in the DB

- **Permissions:** `access/permissions.catalog.ts` holds every permission key. The seed syncs it
  to the DB, and keys removed from code are marked deprecated.
- **Roles:** admins create roles at runtime. Only `super_admin` is seeded.
- **Super-admin-only keys:** keys such as `roles.assign` and `inventory.adjust` are marked
  `assignable=false`, so they can be held only by `super_admin`.
- **Requesting an adjustment (2026-12-23):** `inventory.adjust_request` is assignable, also at one
  warehouse. It only lets a role request a stock adjustment on the warehouse panel route
  (`POST /v1/wms/stock/adjustments`). Approve, reject, the owner fix and the admin route keep
  `inventory.adjust` / `inventory.adjust_major`. A deploy needs `db:seed` to add the key to the DB.
- **Why:** routes check stable keys, while the business can shape roles without a deploy.

### D-13 · Short access tokens, rotating refresh tokens, Redis revocation

- **Access tokens:** EdDSA JWTs that live 15 minutes and carry a session id (`sid`).
- **Refresh tokens:** opaque, stored only as SHA-256, and rotated on every use. Reusing an old one
  revokes its whole session family.
- **Revocation:** sets `revokedAt` in the DB and writes `revoked:sid:<id>` to Redis for 15 minutes.
  The gateway rejects flagged sessions immediately.
- **Status:** designed; only revocation is implemented so far.

### D-14 · OTPs and rate limits in Redis

- OTPs are short-lived and single-use, and are stored only as an HMAC.
- Per-destination and per-IP rate limits use fixed windows.
- If Redis is down, OTP send and verify fail closed with 503.
- The durable trail is `auth_events`. `credentials.lockedUntil` is the lockout backstop.

### D-15 · Audit tables are append-only at DB level

Triggers raise SQLSTATE 42501 on UPDATE, DELETE and TRUNCATE of `auth_events` and
`admin_audit_log`. `infra/docker/postgres/roles.sql` also revokes those rights from the app role.
Archival will run as the migrator role.

### D-16 · `User` owned by the `users` module; no cross-module FKs

`User` lives in `users.prisma`. The credential, MFA and device tables in the auth module reference it
by a plain indexed `userId`, with no foreign key and no cascade. That is acceptable because users are
only ever soft-deleted (`deletedAt`), and it keeps every module extractable.

### D-17 · One `admin_audit_log` owned by the `audit` module

`AdminAuditLog` (actor, action, target, before/after, reason, metadata, ip, requestId, time)
replaces `AccessAuditLog`. Every admin change writes it through `auditService.record(entry, tx)`, in
the same transaction as the change. Login and security events stay in `auth_events`.

### D-18 · Admin APIs fail closed; GLOBAL-scope checks for now (temporary)

- **Tokens:** until the tokens module verifies access tokens, the container's `tokenVerifier`
  rejects every token, so admin routes answer 401.
- **Scopes:** `requirePermission` counts only GLOBAL role assignments. Scoped checks (warehouse,
  region, vendor, own) come with the modules that own scoped resources.
- **Lockout guard:** the last active Super Admin can never be suspended, deleted or moved to
  another role.

### D-19 · Per-service `.env` overrides the root `.env` — superseded by D-21

- **Precedence:** shell variables first, then `services/<svc>/.env`, then the root `.env`. The
  `dev` scripts (repeated `--env-file-if-exists` flags) and `prisma.config.ts`
  (`process.loadEnvFile`) both follow this order.
- **Why:** each service keeps its own `DATABASE_URL` without clashing with the others.

### D-20 · Event contracts are producer-owned, versioned and secret-free

- **Ownership:** contracts live in `@farmx/infra/events/contracts/<producer>.events.ts`.
- **Versioning:** a breaking change becomes a new `.vN`.
- **Content:** no secrets, minimal personal data, and consumers must honour `user.deleted.v1`.
- **Dropped:** `user.password_reset_requested.v1`, because an OTP must never travel in an event.

[event-contracts.md](event-contracts.md)

### D-21 · One shared database in `@farmx/database`; `features/` service layout

- **Database:** one Postgres database `farmx` and one `DATABASE_URL` for every service, like one
  MongoDB cluster with all collections. The whole schema, all migrations and the generated client
  live in `packages/database` (single source of truth). `getDatabase()` gives one client and one
  pg pool per process (safe pooling).
- **Clean separation:** only repositories (and the DI container) may import
  `@farmx/database/client`; ESLint enforces it. Each feature still owns its models
  (`prisma/schema/<service>/<feature>.prisma`) and queries only those.
- **Layout:** every service uses `src/features/<feature>/` (routes, controller, service, repository,
  validation, types, module, index), `routes/index.ts`, `config/`, `server.ts` and
  `tests/unit` + `tests/integration`. Empty placeholders are not kept.
- **Kept:** PostgreSQL (not MySQL: triggers, arrays and partial indexes are in use), TypeScript and
  Fastify.
- **Cost:** services share one schema history, so a migration is reviewed for every service it
  touches; the database is a shared failure point.

[06](../implementation-plan/06-single-shared-database.md)

### D-22 · Per-service append-only audit table

`admin_audit_log` belongs to auth-service's audit feature, and features never query another
feature's tables. farm-service therefore keeps `farm_audit_log` with the same columns, written via
`auditService.record(tx, actor, entry)` in the same transaction as the change, append-only by the
D-15 trigger. **Cost:** a unified admin audit view needs a read model later.

### D-23 · Permission checks outside auth-service

A service reads auth's cached access summary (`perms:<userId>`, valid while its `v` equals
`rbac-version`) with one MGET. On a miss it calls auth `GET /internal/access/:userId/permissions`
(internal token), which refills the cache. Any failure denies. Unknown keys throw at route
registration. **Cost:** one extra hop on a cold cache.

### D-24 · PAN and Aadhaar storage

PAN: AES-256-GCM (`panCipher`, `panKeyId` for rotation), HMAC-SHA256 `panHash` for dedupe, and
`panMasked` for display. Aadhaar: only the last 4 digits, the provider reference and the result;
the number lives in request memory only and is redacted from logs.

### D-25 · Farm ID

`FX-{territory}-{type}-{serial:05}`. The type comes from the primary production type
(L, B, BB, LB, H, FM, R). The serial comes from `farm_id_sequences` (atomic upsert, row lock per
territory and type). The ID is issued only on activation and is immutable by trigger (42501); a
wrong ID is closed and replaced, never edited.

### D-26 · Geo masters in farm-service (interim)

`territories` and `pin_codes` (with node ids and names) live in farm-service until
logistics-service owns nodes; then they become an event-fed read model. Node ids in the seed are
fixed placeholders.

### D-27 · `/internal/*` never routed

The gateway refuses any path with an `internal` segment (404) before proxying, and farm-service is
proxied only under narrow prefixes. Internal routes also require `x-internal-token` and are
hidden from Swagger.

### D-28 · Category tree: adjacency list + materialized path

`categories.parentId` is the source of truth. `path` (`/<rootId>/…/<id>/`) and `depth` serve
subtree and ancestor reads in one query: `path LIKE '<prefix>%'` on a `text_pattern_ops` index.
A move rewrites the whole subtree in one `UPDATE` under a tree-wide advisory lock, after cycle and
depth checks. The live tree is cached whole (in-process for 30 s, then Redis for 10 min), so
storefront reads never hit Postgres and answer 304 on a matching ETag. Cost: admin writes are
serialized (they are rare). Depth limit: `CATALOG_MAX_CATEGORY_DEPTH`.

### D-29 · One Swagger for every service

Services publish only their OpenAPI spec (`/api-docs.json`, no UI). The api-gateway fetches all of
them in parallel (2 s timeout each), rewrites paths to public `/v1/...` paths, merges tags and
components, and serves one Swagger UI at `/api-docs` (+ `/api-docs.json`). The merged spec is
reused for 15 s, and a service that is down keeps its last good spec. Per-service docs URLs
(`/v1/*/api-docs*`) are refused at the gateway. A new service adds one entry to
`api-gateway/src/features/docs/docs.module.ts`.

### D-30 · MFA opt-in by default

Product decision (2026-11-14): users and admins turn MFA (TOTP) on from settings. Once it is on,
every login needs the code (`mfa_required` → `/auth/mfa/verify`). With `MFA_ENFORCED=false` (the
default), the `mfaRequired` flags on accounts and roles are ignored at login, and a user may turn
MFA off again. Set `MFA_ENFORCED=true` to restore mandatory enrolment for flagged accounts (e.g.
Super Admin). Cost: a staff account without MFA is protected by its password alone; turn
enforcement on before go-live.

### D-31 · Promotions engine in order-service

Offers and coupons live in order-service (`promotions`, `offers`, `pricing` features), next to the
future checkout that must re-check them in one transaction. The engine is pure and works in integer
paise / basis points: base price → line offers (BUNDLE_PAIR opt-in, else one of COMBO > PERCENTAGE >
FLAT per line) → one manual coupon → one auto bonus (stacks only when both are stackable, else the
bigger saving wins) → one freight benefit → GST per line on the discounted value (half-up per line,
HSN totals = sums of lines). Discounts are split pro-rata with the leftover paise on the largest
lines, so every line carries its exact share for GST and later refunds. Farm and variant data come
from event-fed projections (`farm.facts_changed.v1`, extended `VariantFactsV1`), never from
another feature's tables. Admin permissions reuse `pricing.view` / `pricing.manage` (the catalog's
"Pricing, discounts & promotions" module). Base price is the list price until pricing-service adds
tiers and membership. Cost: projections start empty — existing farms and variants appear only after
their next change event (a one-off republish is needed before go-live).

**Scope (2026-11-18):** order-service is Phase 1 only — the promotions engine. Cart comes next, then
Orders / Checkout (checkout re-checks usage limits under row locks and writes the redemptions).

### D-32 · Cart: row lock + one-statement writes, guest token, version-bound checkout

Cart lives in order-service (`carts`, `cart_items`, natural key `(cartId, variantId)`), one per
customer (`userId` unique, kept forever) or per guest (random UUID v4 `guestToken`, sent as
`X-Cart-Token`, 30-day sliding expiry). Every write is one short transaction: lock the cart row
(`SELECT … FOR UPDATE`), then ONE statement that reads the lines on a fresh snapshot, checks
min / max / known stock / line count, upserts and bumps `version`. There is no app-side
read-modify-write, so parallel taps add up and never pass a limit. "+" adds (`qty` increment);
the quantity box is absolute (idempotent) with an optional `expectedVersion` (409
CART_VERSION_CONFLICT). Login merge is one conditional statement (guest ACTIVE → MERGED), so it
runs exactly once; duplicates are summed and capped at the max order qty. Prices are never
trusted: the line snapshot only drives PRICE_CHANGED notices; GET re-reads the projections. Stock
is a soft check (inventory projection; unknown never blocks); the reservation belongs to order
placement. Checkout must lock the same cart row first and compare the quote's `cartVersion`
(`lockForCheckoutInTx` → 409 CART_CHANGED), then call `removeOrderedInTx` in the same
transaction. Lock order everywhere: cart → items → promotions.

### D-33 · inventory-service: central stock, DB-guarded reservations

inventory-service :3008 owns warehouses (+ PIN coverage, allocation priority), warehouse × variant
stock levels (onHand, reserved, damaged, safetyStock, reorderLevel), manual stock operations, an
append-only ledger, and reservations. PostgreSQL is the truth. Every reserve is a conditional
`UPDATE … WHERE onHand − reserved − safetyStock >= q` in lock order; CHECK constraints are the final
guard. Business settings live in `inventory_settings`. Not a WMS (no bins, picking, batches yet).
Plan: `~/.claude/plans/inventory-service-d33.md`. Amended by D-36.

### D-34 · Admin-confirmed orders; separate status columns

An order is created as `PENDING_ADMIN_CONFIRMATION`; staff confirm or reject it. `status` (business
lifecycle) is separate from `paymentStatus`, `stockStatus` and `refundStatus`, each changed only by its
own source. Every transition is one transaction under the order row lock and writes an append-only
`order_status_events` row. Supersedes the FR-ORD-01 state names; FR-ORD-08's tele-caller
confirmation queue is the admin review queue. Details: `docs/oms/`.

### D-35 · Prepaid before review

Customers pay at placement (BL-12). Confirm requires `paymentStatus=PAID` and `stockStatus=COMMITTED`
and no payment exception. Rejecting a paid order always creates a refund request.

### D-36 · Reservation timing (amends D-33)

Reserve ACTIVE at placement with TTL = `paymentWindowMinutes` (30) → COMMITTED (no expiry) on
`order.paid` → ISSUED (onHand −q) at dispatch (BL-07) → or RELEASED on reject/cancel/fail. A
10-minute hold cannot cover a manual review; reserving only at confirm would oversell paid orders.
Cost: committed stock waits for review — bounded by `adminAutoRejectHours` and a nightly orphan sweep.

### D-37 · payment-service

New service :3009, the only one that talks to Razorpay (plain `fetch` behind a `PaymentProvider`
interface; `MockProvider` for dev/test, refused when `APP_ENV=prod`). Owns payments, attempts,
signature verification (verify API + webhooks, raw-body HMAC, event-id dedup), refund execution and
reconciliation jobs. Order-service decides; payment-service executes.

### D-38 · Asynchronous side effects

Request paths do one transaction (checkout adds two idempotent internal calls) and return.
Notifications, invoices, refunds and analytics are outbox events consumed later; timers and retries
are BullMQ jobs. Future notification / invoice services only bind queues — no order or payment
code change.

### D-39 · Shipments (planned, F1)

On confirm, one shipment per warehouse; each runs ALLOCATED → PICKING → PACKED → DISPATCHED →
OUT_FOR_DELIVERY → DELIVERED independently. Order DELIVERED only when all active shipments are
delivered, PARTIALLY_DELIVERED otherwise. Delivery needs a verified OTP and a proof record.

### D-40 · Delivery OTP policy (planned, F1)

`crypto.randomInt`, length setting (default 6), HMAC-SHA256 with a pepper for verification plus an
AES-256-GCM copy for the owner's in-app view; TTL 12 h; lock after 5 attempts; resend cooldown 60 s,
max 3, each resend supersedes the previous OTP. Never logged, never in events (SMS via internal call).

### D-41 · New permissions

`orders.confirm` (confirm / reject / bulk; GLOBAL or REGION, sensitive) and `orders.configure`
(order settings; GLOBAL, sensitive). Existing `orders.*`, `payments.*`, `refunds.*` keys are reused.

### D-42 · Deferred

Shipments / OTP (F1), notification-service, invoice-service, returns, wallet, NEFT/RTGS, payment
links, recurring orders, quotations, settlements, e-invoice IRN.

### D-43 · Unpaid orders fail

Not paid by `paymentDueAt` + `paymentGraceSeconds` (after a live gateway check) → status FAILED
(`PAYMENT_NOT_COMPLETED`), paymentStatus EXPIRED, stock released, redemptions reversed. FAILED (system)
is distinct from CANCELLED (a person) and REJECTED (an admin).

### D-44 · Late and racing payments

A capture for a still-pending order whose hold expired triggers an inventory recovery commit; if
stock is gone the order FAILS with an automatic refund. A capture for a terminal order is recorded
but never revives it — it is refunded automatically. Recovery cases R1–R9: `docs/oms/03-state-machines.md`.

### D-45 · Two refund lifecycles

Order-service `OrderRefundRequest` (REQUESTED → ACCEPTED → COMPLETED / FAILED → RETRY_REQUESTED /
MANUALLY_RESOLVED) records the decision; payment-service `Refund` (CREATED → PROCESSING → PROCESSED /
RETRYING → FAILED_FINAL) executes it. Both keyed by a unique `sourceRef`, so retries never refund
twice. `paymentStatus` changes only on completion.

### D-46 · Notification service

One notification-service (:3010) for every app and channel: in-app inbox (+ SSE live updates over
Redis pub/sub), push (FCM HTTP v1 called directly, no firebase-admin), email (SMTP) and SMS
(adapter; console until a DLT gateway is chosen). Producers never call it: it consumes published
events (outbox → RabbitMQ) and staff sends. At-least-once with idempotency: inbox + business dedupe
keys, `Idempotency-Key` for admin sends, atomic delivery claims, one BullMQ job per attempt,
backoff ≤ 1 h, FAILED deliveries as the DLQ. The consumer transaction does DB work only; audiences
that need auth-service (staff by permission / warehouse, whole apps) fan out in a background job.
Each app has its own inbox, chosen by the token's user type. No email / phone is stored: workers
fetch verified contacts from auth-service at send time. SECURITY / CRITICAL bypass opt-outs and
are system-only; PROMO is opt-in. Details: `docs/notifications/`.

### D-47 · Order money ledger

order-service keeps an immutable `order_transactions` ledger: one row per capture
(`payment.captured.v1`) and per refund (`payment.refund_processed.v1`), in integer paise, keyed
`capture:<paymentId>` / `refund:<refundId>` (unique), written in the same inbox transaction as the
event, before the lifecycle. Append-only (trigger), positive amounts (CHECK); totals are always sums,
so event order never matters. A 15-minute job reconciles settled rows per payment with
payment-service totals into `order_ledger_checks` (MISMATCH listed for finance, nothing
auto-corrected). payment-service stays the executor (D-37). Wallet / split tender is out of scope.

### D-48 · GST invoice core (order-service)

Tax documents (tax invoice, bill of supply, credit note) live in order-service (`tax_documents` +
`tax_document_lines`), issued **per shipment at dispatch** through
`ordersService.issueShipmentInvoiceInTx` (the F1 hook; nothing issues until F1 calls it). The
order's checkout snapshot is billed, never re-priced: each line's share for a shipment is
`round_half_up(amount × cumulativeQty / orderedQty)` minus the same for earlier shipments, so all
documents of an order add up to it exactly; freight is billed on the first invoice. Numbers
`<series>/<fy>/<7 digits>` (≤ 16 chars) come from `invoice_sequences` in the issuing transaction
(row-locked, gapless; lock order order row → sequence row). Idempotent per shipment
(`ship:<id>`); invalid data → 409 INVOICE_INVALID (dispatch blocked). A DB trigger makes issued
documents immutable except PDF / IRN / credit-status columns. E-invoice (IRN) fields exist but are
off (< ₹5 crore). GST assumptions awaiting business confirmation: docs/invoices (plan).

### D-49 · Product reviews & ratings (product-service `reviews` feature)

Reviews live in product-service (`product_reviews`, `review_eligibilities`, `review_votes`,
`review_reports`, `product_rating_summaries`). **Verified purchase only**: a customer may review a
product only after `order.delivered.v1` (contract defined ahead of its producer, F1 shipments/POD)
created an eligibility row, within `REVIEW_WINDOW_DAYS` (180). One live review per customer per
product (partial unique index); deleting frees the slot. Moderation is **auto-publish + flag**:
a rating or clean text publishes at once; images, links, phone, email, banned words, ALL-CAPS or
repeated characters → PENDING. `REVIEW_AUTO_HIDE_REPORTS` (3) open reports auto-hide a review until
an admin decides. Admin state machine approve / reject / hide / restore (reason for reject / hide,
`reviews.view` / `reviews.moderate`). Ratings count PUBLISHED reviews only and are kept as running
totals updated by **deltas** in the review transaction (atomic upsert), denormalised to
`products.ratingAvg` / `ratingCount` for cards, `sort=rating` and `minRating`. Author names are a
masked snapshot ("Ramesh K.") from auth-service. Events: `product.review_moderated.v1`,
`product.rating_changed.v1`.

---

### D-50 · Content & news (farm-service `content` feature)

News feed, disease alerts and the knowledge library live in farm-service (`content_*` tables), next
to the farm facts used for targeting (territory + production types of the reader's farm; empty
target list = everyone). Flock-stage / membership-tier targeting and the market-price card are
deferred; content is English only.

- **Alert accuracy:** ALERTs and `clinical` topics publish only with ≥ 1 cited source and a sign-off
  by a vet in the **verified reviewer register** (`content_reviewers`: Veterinary Council
  registration no., `validUntil`, verified by another admin). The sign-off is bound to a SHA-256 of
  the reader-visible fields: any edit voids it. The public byline comes from the register.
- **Separation of duties:** author (`content.manage`) → vet (`content.review`, new key) → a
  different approver (`content.publish`). Corrections of live items are two-person too
  (`content_revisions`, one PENDING per item, stale `baseVersion` → 409) and show a public
  "Updated" note. Taking content **down** (expire now, retract as wrong, archive) is a single,
  reasoned, audited action. Every transition → append-only `content_status_events` + audit row.
- **Expiry:** ALERT needs `expiresAt` ≤ 30 days (default 14); `content-tick` (BullMQ, 60 s) expires
  due alerts and publishes due SCHEDULED items; `extend` stays ≤ 30 days and needs a sign-off
  younger than 30 days. RETRACTED is final; readers then see only the withdrawal note.
- **Offline:** `POST /library/sync` takes the copies a device holds and answers KEEP / REPLACE
  (newer `contentVersion`) / DOWNLOAD / MARK_ENDED (expired: 7 days with a banner) / DELETE
  (retracted, archived, unsaved). Max 50 offline items; re-validate within 7 days.
- **Location privacy:** no API, event or notification carries farm / reader coordinates; distance
  is a bucket (`<5 km` … `50+ km`); alert areas are stored rounded to 2 decimals and shown to
  admins only.
- **Speed:** feed / search / detail cached per reader segment under a Redis generation counter
  (`INCR` on any visible change, no key scans); card queries select card columns only; views
  deduped per reader per day and buffered in Redis, flushed in one batched UPDATE; english FTS
  (generated weighted tsvector + GIN).
- **Push:** `content.published / corrected / retracted.v1` (no coordinates or ids of readers).
  notification-service resolves readers page by page from farm-service
  (`GET /internal/farms/content/:id/audience`, keyset on user id, segment ∪ savers) through the
  resumable fan-out; dedupe key `content.<kind>:<id>:v<contentVersion>`. New category `CONTENT`
  (opt-out); CRITICAL alerts are mandatory; routine (NORMAL) content pushes stop after 3 per user per
  24 h (inbox only).

### D-51 · Shop by Problem (diseases) + flock-stage filter (product-service)

- **Diseases are master data, not code:** `diseases` (name, slug, description, icon, sortOrder,
  isActive) + `product_diseases` junction, both in the `products` feature (the FK to `products` must
  stay inside one feature, like lookups). Admin CRUD `/v1/admin/catalog/diseases`
  (`catalogue.manage`, audited, If-Match versions).
- **Delete is soft only** and refused (409 `DISEASE_IN_USE`) while a live, active product is linked.
  Links to inactive / deleted products stay as history. Deleted diseases never show, never resolve
  by slug and cannot be newly linked; a product edit replaces only links to live diseases.
- **Slugs:** name and slug are unique among live rows only (partial unique indexes), so a deleted
  disease's slug can be reused. History references the disease id, never the slug.
- **Flock stages** are a new lookup group `FLOCK_STAGE` (admin-managed like species).
  `products.productionStages` keeps its `text[]` column but now holds FLOCK_STAGE codes, validated
  on write (live + active); GIN index for `hasSome`. Legacy free text is mapped by
  `pnpm --filter @farmx/product-service stages:map [-- --apply]` from code → label → `meta.aliases`
  (dry run first; unmapped values left as-is + CSV report; audit row per product).
- **Counts = storefront-visible products only** (the list's own `storefrontWhere`: published, active,
  live, active variant, visible category, active brand). Disease cards are cached 60 s under the
  product list version, which every product write, status change, disease write and lookup write
  bumps; a disease edit also drops linked product pages.

### D-52 · Storefront Filter & sort sheet (product-service + inventory node stock)

- **One selection, two endpoints:** `GET /v1/catalog/products` and `/products/filters` take the same
  filters (`resolve()` in the storefront builds one `StorefrontFilter` for both), so facet counts
  always match what a tap returns. The list adds `meta.total`; `/filters` adds `total` for the
  "Show X products" button.
- **Disjunctive facets:** species, diseases and brands are counted with every other filter applied
  but not their own (each facet's own dimension is dropped from the `where`). Selected values stay
  listed even at 0. Cached 60 s per normalised selection under the product list version.
- **Manufacturer = brand** (existing `brandId` filter); free-text `manufacturerName` is not faceted.
- **Disease chips are multi-select:** `diseaseId` / `diseaseSlug` are repeatable (matches any).
- **Sort `shelf_life`** = `Product.shelfLifeMonths` desc, unknown last (batch expiry is not used).
- **"In stock at <node>":** nodes are inventory warehouses (`farm.primaryNodeId`).
  `inventory.availability_changed.v1` gains an optional `byNode` (full per-node set, allocatable
  only). It is additive, so it stays v1. inventory-service dedups on a `nodeStockKey` ("nodeId:qty,…"),
  so a depot-to-depot transfer re-publishes. product-service keeps `variant_node_availability`,
  which is replaced per variant under the same `sequence` guard. Filter = `inStock=true&nodeId=…`;
  `nodeId` alone does nothing. The app reads the node name from `GET /v1/farms/geo/pincodes/:pin`
  and hides the toggle when the farm has no node.
- **"Covered by my prescriptions" is deferred** until an Rx service exists; `/filters` returns
  `rx.available=false` so the app shows the toggle disabled.
- **Compliance:** filters only narrow `storefrontWhere`; sponsored placements never go through it.

### D-53 · Book a Sales Call → call-service (:3011)

- **Own service** `call-service` (Figma C-12a/d/e). Plan: experts → pooled availability → hold →
  confirm → call journey; leads scored SQL / MQL / ENQUIRY.
- **Hold and booking are one row** (`call_bookings`). Double booking is impossible because of a
  gist `EXCLUDE (expertId =, tsrange(blockedStartAt, blockedEndAt) &&)` over HELD / CONFIRMED /
  ACKNOWLEDGED / IN_PROGRESS.
  - The blocked range includes **per-channel buffers**, snapshotted on the row.
  - Inserts use `ON CONFLICT DO NOTHING` and try the next rep.
  - Stale holds are expired inside the hold transaction, because the constraint cannot use `now()`.
- **No network calls inside transactions.** Farm ownership and the versioned price quote are fetched
  first. Confirm re-quotes and returns 409 `PRICE_CHANGED` when the version moved. After confirm, the
  price and quantity are frozen by a trigger; snapshots change only on erase.
- **Recommended-expert card ≠ assignment** (`RECOMMENDATION_ONLY`). VET profiles are never bookable
  (DB CHECK), because leads never touch Rx.
- **Three separate append-only consents:** ROUTING, SHARE_WITH_BRAND, RECORDING. Withdrawing share
  consent reassigns the call away from a vendor rep. Erase redacts PII and keeps non-PII facts.
- **NO_ANSWER** is an attempt result. **NO_SHOW** (customer) and **MISSED** (rep / system) are final
  and can be rescheduled.
- **Every rule is data** (`call_settings`) and every chip is a row (`call_options`). Telephony is
  mock-only until a vendor is chosen, and production refuses to boot without one.
- **Permissions:** reuse `sales.view` / `sales.manage` and add `sales.configure`. Customers and
  experts are authorised by identity (own records; an active `experts` row).

### D-54 · Wallet & Rewards → wallet-service (:3012) (supersedes the wallet part of D-42)

- **Own service** `wallet-service` (Figma: Points & wallet, Add money, Wallet statement, Points
  ledger, Transaction history). It is the ONLY writer of the wallet ledger. Plan:
  `~/.claude/plans/pasted-content-id-4f6a-deeply-analyze-serene-squirrel.md`, phases W1–W6.
- **Closed-loop wallet:** money can only be spent on FarmX orders. No transfer, withdrawal or P2P
  (keeps it outside RBI PPI licensing). Checkout is paid by **wallet only OR gateway only** (no
  split tender). Points earn only on `order.delivered.v1` (F1).
- **Double-entry, append-only ledger in PostgreSQL** (integer paise; Redis never holds balances):
  - every `wallet_journals` row has ≥ 2 `wallet_postings` summing to 0 (deferred constraint trigger);
  - journals / postings / accounts cannot be updated or deleted (triggers); corrections are
    REVERSAL journals;
  - a USER balance changes only through one conditional `UPDATE … WHERE balance + Δ ≥ 0 AND
status = 'ACTIVE'` (credits always land, even when FROZEN), and the posting chain trigger
    requires `balanceAfter = previous + amount = account balance`; a deferred trigger rejects any
    balance change without a matching posting;
  - SYSTEM accounts (GATEWAY_CLEARING, ORDER_SETTLEMENT, REWARDS_EXPENSE, ADJUSTMENT) carry no
    running balance (derived from postings), so no hot row exists.
- **Idempotency in the database:** `wallet_journals.idempotencyKey` is unique and claimed with
  `INSERT … ON CONFLICT DO NOTHING` first; a concurrent duplicate waits, then replays the winner.
  The same key for a different movement → 409 `IDEMPOTENCY_KEY_REUSED`.
- **Fast failure under contention:** wallet transactions run with `lock_timeout = 3 s`; a lock or
  pool timeout → 503 `WALLET_BUSY` (retry with the same key is always safe).
- **Top-ups reuse payment-service (W2):** `Payment.purpose` = ORDER | WALLET_TOPUP (CHECK: an
  order payment has orderId / orderNo, a top-up payment has `referenceId` = top-up id). Top-up
  outcomes go out only as `payment.topup_*.v1`, so order consumers never see them, and an order
  refund can never touch a top-up payment. The wallet is credited with the **captured** amount once
  (ledger key `topup:<id>`), even after the top-up expired; event, live check and reconcile job all
  funnel into one locked `applyInTx`.
- **Wallet checkout (W3):** payment-service provider `WALLET` debits the whole order through
  wallet-service (`pay:<paymentId>`) and then runs the normal capture path, so the order lifecycle,
  late-payment refunds and the order ledger are unchanged. Refunds of a WALLET payment are wallet
  credits (`refund:<refundId>`, serialised per payment, never above the debit). order-service only
  stores `paymentMethod` and pre-checks the balance; the debit stays authoritative.
- **Reward points (W4):** a separate double-entry ledger (`points_*`) with AVAILABLE / PENDING / DEBT
  buckets checked against SUM(postings) at commit, and lots for FIFO-by-expiry spending, exact
  expiry and reversal. Earned on `order.delivered.v1.netPaidPaise` (PENDING for the hold days);
  a refund reverses the refunded share (own lot → other lots → DEBT, settled by the next earn).
  Conversion = points debit + wallet credit in ONE transaction; lock order is always points account
  → wallet account (conversion and top-up cashback).
- **Staff console (W5):** manual adjustments need two people (requester ≠ approver in the service,
  a DB CHECK and a final-state trigger); posting happens in the approval transaction with key
  `adj:<id>`. Freeze blocks debits only. A 15-minute ledger check re-derives every balance from the
  postings and lots (the triggers stop bad writes; the check catches anything that bypassed them).
  Permissions: `wallet.view`, `wallet.adjust`, `wallet.approve`, `wallet.configure`.
- **Cost:** one extra service. Table ownership is enforced by code + triggers, and by DB roles
  once `infra/sql/wallet-roles.sql` is applied (wallet-service = `farmx_wallet`, others =
  `farmx_app`, migrations = owner). Guide and runbook: `docs/wallet/README.md`.

### D-55 · Help & Support → support-service (:3013); shared WebSocket layer; self-service account deletion

- **Scope:** one support-service for all four requester apps (CUSTOMER, VENDOR, LOGISTICS,
  WAREHOUSE — the app comes from the token's user type): tickets + live chat, FAQ (search, votes,
  "These may answer it"), versioned legal pages (Privacy Policy …), and the agent console queue.
  Agents are staff with `support.*` permissions; phone / email / WhatsApp tickets are logged by
  agents into the same queue (`channel`).
- **Dynamic priority + SLA:** admin priority rules (first match by sortOrder: temperature classes of
  the snapshotted order, order amount, whole-word keywords, requester type; scoped by app / topic)
  else the topic default. SLA policy per app × priority; business-hours calendars (IANA zone,
  split windows, holidays; DST-safe via luxon). The policy is snapshotted on the ticket. Resolve
  clock pauses in WAITING_ON_REQUESTER (paused working minutes extend the due), restarts on reopen;
  a manual priority change recomputes from the original start. Breaches + auto-close run as ONE
  set-based `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` over partial indexes every
  30 s / 10 min (exactly once across replicas; no per-ticket delayed jobs needed).
- **Concurrency:** ticket no. from a Postgres SEQUENCE; message `seq` gap-free per ticket
  (`UPDATE … lastSeq+1 RETURNING`); `Idempotency-Key` (unique per requester) and
  `clientMessageId` (unique per ticket + sender) make retries safe; claim is a conditional UPDATE
  (one winner); agent actions take `If-Match`; the open-ticket cap runs under an advisory lock;
  auto-assign picks the least-loaded online + accepting agent with `FOR UPDATE SKIP LOCKED`.
  Unread = public messages after the reader's `lastReadSeq` (internal notes never count).
- **One WebSocket layer (`@farmx/infra/realtime`):** upgrade on one path, single-use 60 s connect
  token (GETDEL, audience-bound; browsers cannot send headers), Origin allowlist, per-user socket cap
  and frame rate limit (Redis, shared by replicas), 16 KB frames, JSON protocol with ack / error,
  heartbeat, backpressure drop, session re-validation (revoked sid → close 4001), graceful close,
  rooms + audiences fanned out over ONE Redis pub/sub channel. Services only add frame handlers
  (support: subscribe / message.send / typing / read / queue.subscribe). Agent actions and internal
  notes are REST-only; internal notes reach agent sockets only. Gateway: `/v1/support/chat` is the
  only WebSocket-enabled proxy route. Delivery is best effort: clients resync with `afterSeq`.
- **Uploads:** media-service `POST /upload?purpose=support` stores PRIVATE objects and returns an
  HMAC-signed receipt (uploader, key, type, size, scan status, 1 h). support-service verifies it
  locally (no network) and binds each key to one ticket (unique). Images are re-encoded; PDFs are
  scanned by clamd (`CLAMAV_HOST`; prod refuses PDFs without a scanner). Reads: 5-minute signed
  URLs via `/internal/media/sign-read` after the ticket-access check.
- **Delete Account (auth-service `deletion`):** step-up OTP → PENDING_DELETION + every session
  revoked (revoked-sid flags kill access tokens in all services and close chat sockets) → normal
  login 403 `ACCOUNT_PENDING_DELETION`. Recovery: OTP → single-use 10-minute recovery token (not
  a JWT) → cancel → ACTIVE. After `ACCOUNT_DELETION_GRACE_DAYS` (30) an hourly job (SKIP LOCKED)
  deletes credentials / MFA / devices, anonymises the user (email tombstone
  `deleted-<id>@deleted.invalid`, phone freed) and emits `user.deleted.v1`; support-service scrubs
  requester text and files. auth-service now has an outbox relay (`user.status_changed.v1`,
  `user.deleted.v1`, also from admin status changes / deletes).
- **Permissions:** `support.view|manage|assign|escalate|configure`, `faq.manage`, `legal.manage`.

### D-56 · Warehouse portal → warehouse-service (:3014); Login + Multi-Warehouse (W2); invite-only staff

- **Scope (approved 2026-11-23):** backend for the warehouse portal's Login and Multi-Warehouse
  screens (W2.01–W2.09, every Figma field backed by an API). Dashboard W1, Gate W5 and the React UI
  are out of scope for now. Plan: `~/.claude/plans/tell-one-thing-in-graceful-pine-…md`.
- **Ownership:** the warehouse master + PIN coverage move from inventory-service to
  warehouse-service. inventory keeps `inventory_warehouses` / `inventory_warehouse_coverage` as an
  event-fed, version-guarded projection with the SAME ids (`warehouse.upserted.v1`,
  `warehouse.coverage_replaced.v1`), so stock, reservations and allocation are unchanged. Imported
  coverage keeps its exact priorities (no routing change); missing data (district, manager,
  capacity) is flagged for review, never guessed.
- **WAREHOUSE-scoped RBAC (P0, done):** auth's effective access now carries
  `warehouses: { <warehouseId>: permission[] }` from WAREHOUSE assignments (only keys whose catalog
  scopes allow WAREHOUSE). Before this, scoped assignments granted nothing. The cached entry has a
  shape marker (`s: 2`); other services keep reading GLOBAL `permissions` unchanged. New
  permissions: `warehouse.view|configure|operate` (GW), `warehouse.create|status_change` (G,
  sensitive), `warehouse.team_manage` (GW, sensitive).
- **Invite-only staff (P0, done):** no public sign-up. warehouse-service calls
  `/internal/staff/invitations` (create or reuse an INTERNAL account, grant the role at that
  warehouse, email a 48 h code); the person accepts at `POST /auth/invitations/accept` (code +
  first password, same 400 for any failure) and signs in with `/auth/admin/login`. auth re-checks
  that the caller holds `warehouse.team_manage` THERE and that the role is a warehouse template
  granting nothing the caller lacks there (no privilege escalation); the same rule applies to
  removal (`/internal/staff/assignments/revoke`, ends the member's sessions). Granting only
  refreshes the access cache. Phones are not stored on invited accounts (phones are unique across
  all users); the warehouse keeps its own copy.
- **Roles are global templates:** warehouse screens read them (`/internal/access/warehouse-roles`)
  but never edit them; central admins edit through `PUT /admin/roles/:id/permissions` after
  `GET /admin/roles/:id/usage` ("used by N staff in M warehouses").
- **Event data for the warehouse read model (P0, additive):** `inventory.reservation_committed.v1`
  `lines[{warehouseId, variantId, qty}]`; `inventory.reservation_released.v1` lines are per
  (warehouse, variant) with `warehouseId`; `order.placed.v1` `shipTo {name, district, pinCode}`;
  `VariantFactsV1.weightGrams` (gross grams of one sellable pack → capacity in kg).
- **P1 (done):** warehouse-service :3014 (`/v1/admin/warehouses`, `/v1/admin/wms`): warehouse master,
  SETUP → ACTIVE ↔ LIMITED → INACTIVE state machine with an activation checklist, list / summary /
  CSV export, service areas (districts, PIN ranges, priority HIGH 10 · MEDIUM 50 · LOW 90, imported
  PIN reassign), coverage preview, portal `me` + search. Migration `20261209100000_warehouse_service`
  copies inventory warehouses + coverage (local DB only). inventory's warehouse admin routes are gone;
  its tables are the projection. Districts are free text with suggestions (no official district
  master yet; an LGD import can make them strict later). Prisma 7's adapter does not name the
  violated index, so 409 reasons come from pre-checks plus a re-read after a race.
- **P2 (done):** setup screens. Migration `20261210100000_warehouse_setup` (local DB only).
  - Storage: zones → racks → bins with generated codes (`A`, `A-01`, `A-01-01`). The sum of bin
    limits stays within the rack's weight and volume, checked under the rack's row lock.
  - Dock & yard: doors, bookings, staging areas and yard slots. A `btree_gist` exclusion
    constraint stops overlapping open bookings on one door; a locked pre-check gives the 409
    `DOCK_BUSY` first. Unloading capacity is reported per unit (tonnes, pallets), never summed. A
    door's unit is frozen while it has open bookings.
  - Calendar: 7-day hours, shifts (overnight allowed, break inside the shift), holidays (closed or
    limited hours) and cut-offs, all `HH:mm` in the warehouse timezone.
  - Storage rules: saved with `enforcement: NOT_ENFORCED` until put-away (W8). `warnings[]`
    (e.g. `SAME_ZONE_CONFLICT`) mark a rule "needs review". Distance is stored in metres and
    measured between zones.
  - Team: invite-only through auth (`team_manage` at the warehouse, no escalation). The phone and
    work areas live in `warehouse_staff_profiles`, because auth phones are unique per user. The
    roles panel is read-only.
  - Staff documents: a new private media purpose, `staff_document` (folder `staff/`). Receipts are
    HMAC-signed by media-service and verified locally; each consumer checks its own `purpose`.
    Files are read only through 5-minute signed URLs.
  - The activation checklist now also needs an active zone and weekly hours.
- **P3 (done):** W2 numbers. Migration `20261211100000_warehouse_stats` (local DB only).
  - inventory: the variant projection keeps `rootCategoryId` (= `categoryPath[0]`) and
    `weightGrams`; the migration backfills both from product + catalog tables. New internal
    `GET /internal/inventory/warehouse-stats` gives, per warehouse, on hand / reserved / damaged /
    sellable, SKU count, `usedKg` (integer grams → kg, unknown weights excluded and counted) and
    stock by root category.
  - warehouse-service pulls it with one BullMQ job (`refresh-stats`, every
    `STATS_REFRESH_SECONDS`, default 60) into `warehouse_stock_current`,
    `warehouse_stock_by_category` and today's `warehouse_daily_stats` row (the last refresh of
    the local day wins; gives "vs last 7 days" and "vs yesterday"). Screens read only these rows. If
    inventory is down, the last snapshot stays, with `stale: true` after 3 missed refreshes.
  - Order read model from events (see event-contracts): NEW → ALLOCATED → DELIVERED, or
    CANCELLED. Deactivation returns 409 `HAS_OPEN_ORDERS` while NEW or ALLOCATED rows exist.
  - New screens: `GET /:id/overview` (cards, status board, information box), `GET
/:id/stock-by-category`, `GET /:id/orders`. W2.01 list rows, the summary and `GET /:id` now
    carry stock units, used kg and capacity use %.
  - Cards whose module does not exist yet (transfers, picking stages, performance, near-expiry)
    return null with `modules` flags.

### D-57 · Warehouse portal Order Fulfilment (W3) + In-stock Management (W4); WMS owns physical stock; OMS F1 shipments

- **Scope (approved 2026-11-23, built 2026-11-24):** every widget of W3.01–W3.16, W3.18 (prepaid
  parts), W3.19 (views) and W4.00–W4.11 has its own API, on two audiences with the same handlers:
  warehouse panel `/v1/wms/*` (caller's warehouses; out of scope → 404) and admin panel
  `/v1/admin/wms/*` (GLOBAL grants). Customer `/v1/shipments/*`, 3PL driver link `/v1/driver/*`.
  Plan: `~/.claude/plans/c-projects-farmax-documents-fa-compiled-teapot-…md`. W3.17 Scheduled,
  W3.18 credit and W3.19 "Create bulk order" are a later phase (business sign-off: prepaid only).
- **D-57a stock (Phases 1–2):** warehouse-service owns batch × bin × status × owner stock
  (columnar positions, one writer `stockEngine.apply`, every move checked against the lifecycle
  table), receipts (CN / RT), unit QR, COA, quality, adjustments (maker-checker), thresholds,
  vendors, restock (RST, approve ≠ requester) and transfers (TR). inventory keeps warehouse × SKU
  totals + reservations, fed by `warehouse.stock_changed.v1`; its stock-write APIs follow the
  `stockWritesMode` flag (INVENTORY → FROZEN → WMS) with a 72 h rollback window.
- **D-57b fulfilment (Phases 3–5):** the OMS F1 shipment (one OPEN shipment per order × warehouse;
  a backorder follow-up may ship later) with the state machine PENDING_RELEASE → … →
  READY_TO_DISPATCH → DISPATCHED → OUT_FOR_DELIVERY → DELIVERED → FULFILLED (+ DELIVERY_FAILED,
  RETURNED_TO_WAREHOUSE, CANCELLED; hold is a flag). order-service derives IN_FULFILMENT /
  PARTIALLY_DELIVERED / DELIVERED from `shipment.status_changed.v1` and emits
  `order.delivered.v1`. Each snapshot entry carries the shipment `version`; order-service merges
  them into `orders.shipmentStates` (highest version per shipment wins), because two shipments
  changing at once can each publish a snapshot without the other's change, and events can arrive
  late or out of order. So neither the status nor `fulfilmentStage` (cancel / delivery-edit
  rules) ever moves back on an old event. Gate-out sends `shipment.dispatched.v1` keyed by `dispatchId`; inventory
  issues against the reservation line once (an over-issue → `inventory.issue_rejected.v1` →
  ISSUE_MISMATCH exception).
- **Cross-service reallocation** is a saga (local PENDING → inventory reallocate with an
  idempotency key → local apply → COMPLETED; definitive refusal → FAILED; repeated apply failure →
  COMPENSATED). Allocation reconcile acts only on a mismatch seen twice, never on picked stock, and
  counts open backorders as held.
- **Delivery (D-40 kept):** OTP HMAC + AES-GCM, 12 h, 5 tries, shown in the customer API only —
  never to staff, logs or events. Prepaid settlement ("Settle now") = shortage refund / confirm /
  POD / second-person override approval. 3PL drivers use a hashed 32-byte trip link.
- **Routing rules (W3.12):** rules live in warehouse-service; every change publishes ONE versioned
  snapshot `warehouse.routing_rules_replaced.v1`; inventory applies it at checkout through the
  shared pure evaluator `@farmx/infra/routing` (WMS uses the same one for simulation and W3.04).
  Paused nodes and nodes over their daily cap (cap watch republishes) are skipped. LOWEST_COST is
  listed `available:false` (no fare rates).
- **ATP (W3.13):** net ATP = physical − open demand (+ open backorders) − safety − QC hold −
  blocked − returned; projected 24 h adds transfers due. Storefront sync from
  `inventory.availability_changed.v1`. inventory owns the buffer floor (`bufferFloorPct`, hides
  stock at or below reorder level × % from the storefront) and the cart-hold lease; WMS edits them
  through inventory's internal API.
- **Split / partial / backorder (W3.14):** moved legs run the reallocation saga one at a time;
  backordered units keep their inventory reservation (first claim on incoming stock) and the
  backorder job ships them when stock arrives. Partial-ship CANCEL and backorder cancel go through
  order-service's normal cancel (refund + release; new internal `POST /internal/orders/:id/cancel-lines`).
- **Amendments (W3.15):** delivery details are owned by order-service (new
  `PATCH /v1/admin/orders/:id/delivery`, internal twin, `order.delivery_updated.v1`); decreases =
  cancel + refund. **Increases are refused** (409 BALANCE_PAYMENT_NOT_AVAILABLE): a prepaid order
  cannot take a balance payment yet (needs multi-payment orders in payment-service).
- **Cost:** many new tables (migrations 2026-12-14 … 2026-12-19, local DB only, not Neon); the
  D-56 `orders` read model stays for W2.03; driver-link SMS is not integrated (the link is returned
  to the dispatcher); amendment increases and per-leg planned trips are open items.

### D-58b · Customer profile + farm profile edits match the Figma (account is the source of the owner name)

- **Problem (2026-11-24):** `GET /v1/auth/me` (auth `users`) and `GET /v1/farms/:id` (farm
  `farm_owners` + `farms`) are different records; the owner name and phone were stored twice with
  no sync, and every customer edit was blocked once a farm was ACTIVE.
- **Account = source of truth** for name / phone / email / photo. New CUSTOMER-only
  `PATCH /v1/auth/me` and `POST /v1/auth/me/phone/otp` + `/verify` (OTP to the NEW number, bound
  to `userId|phone`, 409 `PHONE_TAKEN` / `EMAIL_TAKEN`; new email stored unverified). Each change
  is audited and emits `user.profile_updated.v1`.
- **farm-service gets its first event consumer** (queue `farm-service.events`, `EVENTS_ENABLED`,
  `RABBITMQ_URL`): syncs the owner snapshot; a blank account name (fresh phone sign-up) never wipes
  the name typed at registration. The farm outbox **relay is still not started** (separate
  rollout: existing outbox rows would all publish at once).
- **ACTIVE farm edits:** `PATCH /v1/farms/:id` accepts ranked `productionTypes` (+ capacities);
  `[0]` stays fixed because it is in the Farm ID (409 `PRIMARY_TYPE_LOCKED`).
  `PUT /v1/farms/:id/location` works on ACTIVE farms inside the same territory only (409
  `TERRITORY_LOCKED`); it emits `farm.updated.v1`.
- **Read model:** `location.primaryNodeName / backupNodeName / deliveryPromise` come from the geo
  pin directory at read time (no new columns); `owner.panVerified / aadhaarVerified` booleans.
  An accepted PAN card locks the PAN (409 `PAN_LOCKED`).
- **"Keep farm name & send for review" (option A, approved by the owner 2026-11-24):** new
  nullable `farms.invoiceNameReview` (PENDING / APPROVED / REJECTED) + requested/reviewed
  timestamps, reviewer id and note (migration `20261222100000_farm_invoice_name_review`).
  `PUT /farms/:id/billing` with FARM_NAME when the GST names differ → PENDING, and invoices use
  the GST trade name meanwhile (valid for ITC). Staff queue `GET /v1/admin/farms?invoiceNameReview=PENDING`;
  `POST /v1/admin/farms/:id/invoice-name/{approve|reject}` (`customers.verify`, reason, If-Match,
  reviewer ≠ owner/registrar, audited). Approve → `FARM_NAME`; reject → stays on the trade name,
  the reason is shown to the owner. Choosing GST_TRADE_NAME withdraws a pending request.
- **Name-match rule fixed:** `nameMatchesFarm` (GSTIN check) used the lenient `namesMatch` (any
  shared 3-letter word), so the Figma pair "Sri Lakshmi Agro Farms" / "Sri Lakshmi Poultry" counted
  as a match and the mismatch banner never showed. It now uses strict `sameBusinessName` (case,
  spacing, punctuation ignored), the same rule that decides the review. `namesMatch` stays for the
  Aadhaar owner-name check.
- **Deferred (product decisions / other features):** "Gold member" tier (membership feature),
  profile-completeness %, sheds / vaccination schedule / consulting vet / water & litter fields
  (vet + flock features). No push to the owner on the review decision yet (the farm outbox relay
  is off); the app reads `billing.invoiceNameReview`.

### D-59 · Home SDUI: server-driven Home + All Categories pages in user-service

- **Why (2026-11-24):** the app's Home and All Categories screens were hard-coded. Admins now
  reorder, show/hide, schedule, target and A/B-test every block from the CMS without an app
  release. Built **only in user-service** (`features/home`); other services got one-line wiring
  (gateway `/v1/home` + `/v1/admin/home`, permission module `home_layout.view|manage|publish`,
  `userKeys.home*`).
- **Model** (migration `20261223100000_user_home_layouts`): `home_configurations` (layout per page
  HOME | CATEGORIES; DRAFT → SCHEDULED / PUBLISHED → ARCHIVED; `layoutNo`, per-page `publishRev`,
  `settings.orderPhones` by region, `version` for If-Match) → `home_sections` (one widget each:
  14 widget types × 7 data sources, localized `{ en, hi? }` text, `itemLimit`, `minItems`,
  `inline`, `experimentKey`, per-widget `config`, `targeting`) → `home_section_items`. Partial
  unique indexes: one PUBLISHED and one SCHEDULED layout per page.
- **Banners are reused from catalog-service** (`BANNER_PLACEMENT` = a placement code); no
  `home_banners` table. Categories can come live from the catalog (`CATALOG_CATEGORIES`).
- **Product cards = the catalog listing's own product-service card** + `tracking`, `actions`
  (ADD_TO_CART / UPLOAD_RX, PHONE_ORDER by region), `priceBreak` (null until product-service has
  it), `inStockAtDepot`. Wishlist hearts stay out of cached responses (`/me/wishlist/ids`, cap 500).
- **Reads:** `GET /v1/home/layout` (snapshot in-process 5 s → Redis 30 s → DB, filtered per
  request in memory; up to 3 `inline` product sections carry page 1 within a 350 ms budget),
  `GET /v1/home/sections?keys=` (batch ≤ 6) and `/sections/:key` (cursor),
  `GET /v1/home/feeds?keys=` (allowlisted keys only, 400 ms each). Never 401: an expired token
  is served as a guest with `meta.authState: expired`. ETag over the body + `private, no-cache`.
- **Targeting is server-side:** region + depot come from the farmer's own farm (`X-Farm-Id` picks
  among the user's ACTIVE farms, else the oldest; cached 10 min, no farm event to clear it);
  `X-Region` / `nodeId` from the app are ignored; guests have no region. Old apps: `X-SDUI-Version`
  drops widgets newer than the app. A/B bucket = hash(device id + salt), stable across login.
- **Publishing:** If-Match on every write (missing → 400 `IF_MATCH_REQUIRED`, stale → 409);
  publish and rollback both re-check every referenced category / brand / disease / flock stage /
  product / placement (broken active ref → 422, service down → 503); schedule = lazy flip on the
  first read after its time (no job runner); each publish / rollback / flip gets a new
  `publishRev`, which is in every section cache key. Every change is audited (`user_audit_log`,
  target `home_layout`).
- **Future (blank until the data exists):** price breaks; flock stage / week / shed and "products
  for this stage"; isNewUser / hasActiveOrder / segments targeting (rules on them never match);
  feeds APPOINTMENT_NEXT (no call bookings), BUY_AGAIN, VET_AVAILABILITY (no general endpoint),
  REQUIREMENT_DUE; guest region (pincode lookup needs login); image CDN variants + blur
  placeholder; catalog/product deactivate events (user-service has no consumer: ref check at
  publish + `POST …/validate` instead); Prometheus metrics (Pino line per request now).
- **Seed:** `pnpm --filter @farmx/user-service home:seed` creates the Figma HOME + CATEGORIES
  layouts as DRAFTs (idempotent). Create banner placement `HOME_TOP` and pick brands before
  publishing.

---

### D-60 · W16 Sampling & COA → quality-service (:3015); user-side COA; warehouse executes stock moves

- **Why (2026-11-25):** the user asked for W16 (Sampling & COA) and the customer COA screens (C-23 / C-24 / C-25) in a separate service. quality-service **decides**; warehouse-service stays the **only writer of stock** and executes decisions. Release rule is **per SKU** (default MANUFACTURER_COA: QA releases on the approved manufacturer COA, the independent test runs in parallel; INDEPENDENT_COA: release waits for the independent PASS). Labs = manual result entry (LIMS later). User side = COA only (farm stock posting later).
- **Transaction safety:** every change + its audit row + its outbox event commit together; consumers run in the inbox transaction. The receipt event creates the AUTO sample (one per receipt × batch, partial unique index); the warehouse decides QC_HOLD from its own policy projection (no sync call at receipt time).
- **Fail cascade:** a decision = one task per warehouse holding the batch, each executed in its own transaction (row-locked positions, the stock engine, audit, task event). Key = decision × warehouse, status checked under lock → never moved twice. Backoff 1m / 5m / 15m / 1h, FAILED after 6 → decision PARTIAL; `POST /decisions/:id/retry` re-queues only FAILED tasks. Older decisions are SUPERSEDED (`warehouse_batches.qualityVersion`). Blocked batches: later receipts → QUARANTINED, FEFO skips them. Buyers are told at decision time, once per decision × user.
- **Concurrency:** `quality_batch_states.version` (UPDATE … WHERE version = expected) gates every decision; one APPLYING RELEASE per batch (partial unique index); versions on samples, COAs, specs and labs; Idempotency-Key on decisions.
- **Security:** customer routes only show batches the caller received (`quality_batch_buyers`, fed by gate-out); the unit scan shows the order / delivery only to its buyer; the public verify page is an explicit allow-list. Four-eyes: whoever entered results cannot review them. Approve = GLOBAL `traceability.coa_verify`; release / recall = GLOBAL keys.
- **Auditability:** `quality_audit_logs` append-only (trigger); results keep enteredBy + the spec version; the warehouse ledger stores refType QUALITY + the decision.

---

### D-61 · Invoices go live: issued at gate-out, credit notes, customer / warehouse / admin access

- **Why (2026-11-25):** the D-48 invoice core existed but nothing called it and nobody could download (Figma `FarmX Marketplace-4`: "Download tax invoice", "Download Combined Invoices", "GST invoice generated upon dispatch"). The user chose invoices + warehouse print + credit notes + an admin register, with six review points: distributed transaction, credit-note accuracy, immutability, PDF reliability, warehouse access control, GST compliance — and every API fast, race-free, in Swagger and tested.
- **1 · Invoice ↔ dispatch (two databases → saga, no HTTP inside a transaction).** Gate-out (`POST /v1/wms/dispatch/trips/:id/depart`) first checks access + trip state, then asks order-service `POST /internal/orders/:id/shipments/:shipmentId/invoice` for each READY shipment (4 in parallel, 3 s timeout, 1 retry — safe: idempotent). The request carries the packed lines (order line + packed qty) and a `linesHash` (sorted `line:qty`, SHA-256, 16 hex; both services share a test vector); order-service recomputes it (409 `LINES_HASH_MISMATCH`). Then the warehouse transaction dispatches and **re-checks the hash under the shipment row lock** (409 `INVOICE_STALE` → depart again). Refused → 409 `INVOICE_BLOCKED`, unreachable → 503 `INVOICE_UNAVAILABLE`; either way the trip stays as it was. Key `ship:<shipment>:<hash>:<generation>`: same lines → replay; different lines before gate-out → the old invoice is **voided by a full credit note and a new one issued in the same order-locked transaction**; after gate-out (`orders.shipmentStates` ≥ DISPATCHED) → 409 `ALREADY_DISPATCHED`. A shipment later CANCELLED with an active invoice → void credit note from the `shipment.status_changed.v1` consumer, plus a 15-min `invoice-reconcile` job (index-driven: recent active invoices → their orders' states). `DISPATCH_REQUIRE_INVOICE` (Joi forces true in prod) lets dev / test without a seller GSTIN dispatch with a logged warning. `ewayBillRequired` (value > `EWAY_BILL_THRESHOLD_PAISE`, default ₹50,000) is a warning in the depart response.
- **2 · Credit notes — financial accuracy.** Pure `buildCreditNote`: integer paise; per invoice line and per tax head `credit = cumulative(amount, c + k, qty) − cumulative(amount, c, qty)` (same rule as invoices) → notes never exceed the line and add up to it exactly when fully credited (500-case property test). Supply type / split copied from the invoice. Freight only on a full void. **Refund = credit note:** the shortage refund amount is the credit note's grand total (capped by what is refundable), so the money ledger and GST books agree to the paisa. A void is only automatic on an invoice without other credit notes (no mixed arithmetic). CGST s.34(2): after 30 Nov following the invoice's FY no credit note is issued — the refund proceeds and an ALERT is logged. GSTR-1 section: CDNR (registered) · CDNUR (original B2CL) · B2CS.
- **3 · Immutability.** On top of D-48 (no DELETE / TRUNCATE, only PDF / IRN / status columns change), migration `20261225100000_invoice_hardening`: status only moves forward (ISSUED → PARTIALLY_CREDITED → CREDITED), a credit note never changes status, `pdfKey` / `pdfSha256` are set once, READY never goes back. Every render / download / print re-verifies the snapshot's SHA-256 (tamper → 500 + ALERT); stored PDFs are re-verified against `pdfSha256`.
- **4 · PDF reliability.** Existing SKIP LOCKED claim + attempt guard + stale recovery + backoff kept; the 10-s scheduler is the trigger (nothing to lose); the claim query now matches the partial index; 10-s render timeout; fonts loaded once per process. Warehouse print and the combined PDF never wait for the job (render from the verified snapshot). Combined PDFs are cached in a per-replica in-memory LRU keyed by the document set (ids + snapshot hashes) — immutable inputs, so never stale.
- **5 · Warehouse access.** `GET /v1/wms|admin/wms/fulfilment/shipments/:id/invoice.pdf`: `fulfilment.view` scoped to the shipment's warehouse; outside scope → 404 like a missing shipment; only that shipment's active invoice; audited; 30/min; no driver access. The order-service PDF route is internal (service token checked before validation, never routed).
- **6 · GST compliance:** `docs/invoices/gst-compliance.md` (Rule 46 fields → code / tests; points needing CA sign-off).
- **APIs:** customer `GET /v1/orders/:id/invoices` (another buyer's order → empty list, no leak), `…/invoices/:docId/download` (`{url, expiresAt}` 5-min signed; 409 `PDF_NOT_READY` + `Retry-After: 5`), `…/invoices/combined` (PDF, ≤ 20 docs); admin `/v1/admin/invoices` (search with id-keyset paging and date range as UUID-v7 bounds, detail, audited download, PDF retry, GST register CSV ≤ 31 days, streamed, CSV-injection safe). New permissions `invoices.view`, `invoices.export` (run `pnpm db:seed`). Gateway `/v1/admin/invoices`.
- **Measured (`pnpm --filter @farmx/order-service bench:invoices`, local laptop, Postgres in Docker):** service time p97.5 — list 7 ms, register 9 ms, register by order 9 ms, download 12 ms; one Node process at 4 concurrent clients — list ≈ 370–430 req/s at p97.5 17 ms, register by order ≈ 400–470 req/s at 15 ms, register ≈ 250–270 req/s at 24 ms; combined PDF repeat 12 ms, first render (5 docs) p50 ≈ 80 ms, p97.5 ≈ 190–200 ms (gated at 300 ms).
- **Not built:** manual credit notes (`invoices.manage`), ZIP-of-PDFs export, e-invoice IRN / QR, e-way bill generation, `invoice.issued.v1` notification.
- **Future — move PDF rendering to a worker thread (added 2026-11-25 at the user's request):** today every render (background `invoice-pdf` job, combined PDF on a cache miss, warehouse print before READY) runs on the API's event loop, ~15–20 ms of CPU per invoice. During bulk dispatch (many trips departing → many invoices queued) or high load, those renders block request handling and raise API latency on that replica. Plan when needed: a small `worker_threads` pool (size `INVOICE_PDF_CONCURRENCY`) behind the same `renderInvoicePdf` / `renderCombinedPdf` signatures (snapshot in, bytes out, deterministic output unchanged), or a separate renderer process consuming the `order-invoice-pdf` queue; check that tsup emits the worker entry for the production build. Trigger: API p97.5 rising while `invoice-pdf` jobs run.

---

### D-62 · W5 Gate & Weighbridge in warehouse-service (feature `gate`)

- **Why (2026-11-25):** Figma `FarmX warehouse-gate-5` (35 screens W5.01–W5.13) + the Warehouse Screen Flow PDF W5: _Appointment / ASN > Arrival > Gross weight > Verify documents > Approve > Gate pass > Receiving > Exit tare > Net weight > Outward gate pass_. Plan rev 3 (`C:\Users\HP\.claude\plans\c-projects-farmax-documents-fa-effervescent-tiger-…md`) after two user reviews (30 points).
- **User decisions:** PO = an approved PROCUREMENT restock request (RST) + a free-text vendor PO number; weighbridge = **manual entry only** (live device feed Future); receiving = CN link (several CNs per truck, `finalForGate` unloads) **and** a manual "unloaded" button (reason required without a CN → `noReceipt`).
- **Model:** inbound shipment `INB-YYMM-####` (SHP is outbound) → gate entry `GE-…` (one vehicle visit; one ACTIVE entry per shipment and one per truck per warehouse = partial unique keys freed at EXITED / CANCELLED) → append-only weighments (one ACTIVE + one PENDING_APPROVAL per kind) → passes `GPI` / `GPO` (one live per type) → timeline `warehouse_gate_events` (append-only trigger, ids / codes only). Registers: ASN (+ lines with convertedQty), visitors `VIS`, outward material `OM`, security checks. Dock appointments reuse `WmsDockDoor` / `WmsDockBooking` (+ inboundShipmentId, vendorId, asnId, confirmedAt; the booking window is never changed by actual times — dockIn / dockOut live on the entry).
- **State machine (gate.rules.ts, unit-tested row by row):** ARRIVED → WEIGHED_IN → APPROVED (GP-IN) → UNLOADING → UNLOADED → WEIGHED_OUT → PASS_OUT → EXITED. Pauses BLOCKED / HELD store `pausedFromStatus` (unblock resumes there; HELD accept → WEIGHED_OUT). **Turn-away** only before unloading: REJECTED + GP-IN VOID + dock booking CANCELLED in one transaction; optional exit re-weigh (same tolerance vs gross; mismatch → AUTO security HOLD that blocks pass-out / exit); GP-OUT (outcome REJECTED); the shipment action is applied **at EXITED**: REEXPECT → EXPECTED + `rebookingRequired` (gate-in 409 until a new slot) + vehicle-bound / expired documents back to PENDING, others carried forward; CANCEL → CANCELLED. No load rejection after a CN: HELD offers ACCEPT_VARIANCE / REWEIGH (supersedes the ACTIVE reading in the same transaction) / ACCEPT_WITH_DEBIT_NOTE (flag for W6.12).
- **Weight basis:** expected load = invoice gross, else declared net + packaging allowance (per purpose: pct + per-pallet kg); tolerance = max(pct × expected, minKg); no computable expected load → HELD `NO_DECLARED_WEIGHT` (never a silent pass). Scales: calibration in date or 409 `CALIBRATION_EXPIRED`; weight ≤ capacity.
- **Concurrency:** state-guarded `UPDATE … WHERE status = $expected` under the entry row lock; PO row `FOR UPDATE` for wizard / edit / ASN match / ASN convert (remaining = approved − received − open shipments − open ASNs); ASN row `FOR UPDATE` + convertedQty; QR scan ISSUED → USED atomically (scan vs reissue: one wins); pending override and open security hold block approve / pass-out / exit; maker ≠ checker for overrides (capturer), hold resolution (tare capturer), outward material (creator). Every read inside a transaction uses that transaction (pool-starvation bug found by the ×10 race tests and fixed).
- **Idempotency:** generic `middleware/idempotency.ts` on every gate write: Redis `warehouseKeys.idempotency(user, route, key)` = {body SHA-256, status, response}, 24 h; different body → 422 `IDEMPOTENCY_KEY_REUSED`, in-flight → 409, done → replay (`idempotent-replayed: true`). DB guards remain the backstop when Redis is down.
- **Caching / speed:** dashboard reads cached in Redis under `gate:v:{wh}` (INCR after every committed gate write, CN receipt with gateEntryId and INBOUND docks booking change) + the minute bucket; the ETag carries the same parts → 30 s auto-refresh answers 304 with no DB hit; "today" = the warehouse timezone. Redis failure → computed from Postgres (≤ 60 s stale only if a post-commit INCR fails). Measured on the local DB with 50k shipments / 50k entries / 200k events (seeded in a rolled-back transaction): table 3 ms, KPI summary 22 ms, tab counts 22 ms, trigram search 33 ms, activity 0.4 ms, timeline 0.9 ms, vehicle lookup 0.15 ms — all index scans.
- **Security / PII:** permissions `gate.view|operate|approve|security|configure` (GW scopes; run `pnpm db:seed`); QR = own key set `GATE_PASS_QR_KEYS` (kid → secret, rotation) + `GATE_PASS_QR_ACTIVE_KID` (dev: HKDF of the service token); expiry → 409 `PASS_EXPIRED` (410 is not in the shared error catalogue) + reissue API. Mobiles masked in lists / pass snapshots; audit payloads sanitised before writing (mobile / DL / RC masked); outbox events carry ids only; daily `gate-pii-retention` job anonymises visitors (90 d) and drivers (180 d) and deletes DL / RC scans via media-service `/internal/media/delete`. Media purpose `gate_document` (PDF / JPEG / PNG / TIFF ≤ 25 MB; TIFF only for this purpose).
- **CN link (stock receipts):** `POST /wms/stock/receipts {gateEntryId, finalForGate}` always posts; links only while UNLOADING…PASS_OUT (HELD by its paused status), else `warnings[GATE_LINK_SKIPPED]`; a link clears `noReceipt`.
- **Scope:** one active truck per shipment (split consignments = ASN partial convert, one shipment per truck). Future: live weighbridge feed, ANPR / CCTV, OCR, NIC e-way bill API, Sarathi DL check, inbound live route map, boom barrier, vendor-portal ASN UI (the internal API `/internal/wms/gate/asns` is ready), SMS / WhatsApp alerts, W6 receiving screens (debit note, NO_RECEIPT follow-up), a real PO module, one shipment across several trucks. Document numbers keep the YYMM style (`GE-2611-0042`).

### D-63 · Vet consults, chat, prescriptions and lab tests → vet-service (:3016)

- **Why (2026-11-28):** Figma `Documents/FarmX Marketplace-vet` (29 screens: FarmX Vet home, Vet details, Book a consult 1–2, Ask a vet about this order, chat, consultation summary, prescriptions list / detail / PDF, prescription cart, auto-repeat, withdrawal tracker, medical record, reviews, lab tests) + FR-VET-01…11 and FR-RX-01…16. Plan approved after 6 review rounds (57 fixes): `C:\Users\HP\.claude\plans\c-projects-farmax-documents-fa-graceful-summit-of-…md`.
- **User decisions:** extend the ONE realtime layer `@farmx/infra/realtime` (+ Redis Streams fed by a transactional outbox; PostgreSQL stays the chat store, clients resync with `afterSeq`); voice = masked phone call (mock in dev; `VOICE` unavailable in prod until a vendor is chosen), video / Agora = Future; sheds → flocks → bird-count ledger live **in vet-service**; consult and lab fees prepaid via payment-service purpose `VET_SERVICE` + `referenceType`; one live consult per vet; farm delegates may use the order context (farm match, not buyer = caller).
- **Build order:** 1 scaffold + flocks → 2 vets → 3 booking → 4 chat → 5 clinical / Rx → 6 commerce / auto-repeat / withdrawal → 7 labs → 8 reviews / reports / docs.
- **Phase 1 (2026-11-28, built):** sheds (unique live name per farm, ACTIVE ⇄ INACTIVE → ARCHIVED) → flocks (one ACTIVE per shed, `initialStrength` immutable, farmId = shed farm by trigger) → append-only ledger `vet_flock_adjustments` (MORTALITY one per day, CULL / SALE / TRANSFER_IN / TRANSFER_OUT, CORRECTION = signed delta + `correctsType` + reason + audit, never an overwrite) → live `currentCount` changed only by one conditional UPDATE in the same transaction (`status = 'ACTIVE' AND currentCount + delta >= 0`; a backdated loss may not leave any earlier day below 0) → nightly reconcile under `FOR UPDATE`. Egg log per day (If-Match); trend = deaths, mortality % (start of day) and hen-day % with the count **as of each date**.
- **Rules every phase follows:** farm security on every farmer call (`FarmAccess`: owner today, delegates Future; another farm → 404; writes need an ACTIVE farm; 60 s cache; never allows on error); every status / type is a Prisma enum (the Joi value lists are guarded by an enum-drift test, because only repositories may import the DB client); state machines = code tables (`<feature>.transitions.ts`) + conditional updates + the `vet_guard_transition` trigger reading `vet_state_transitions` (generated from code by `pnpm --filter @farmx/vet-service transitions:sql`; read-only for the app by trigger; a DB test compares both ways); generic DB Idempotency-Key store (the key row is inserted first in the business transaction, so parallel duplicates replay); placement takes `FOR KEY SHARE` on the shed, archive / deactivate an explicit `FOR UPDATE`.
- **Phase 2 (2026-11-28, built):** vet profiles + documents, availability rules / time off / holidays with an IST slot engine, freelance applications, option lists, typed settings, the farmer directory (home, ranked list, details, slots, favourites) and doctor profile + presence. Scope: WAREHOUSE vets per warehouse grant, FREELANCE vets GLOBAL-only. Maker ≠ checker on registration verification and on application approval. The farmer pool is one snapshot cached under a version key that every writer bumps after commit. Permission keys are `vets.view|manage|consult|configure` (the plan said `vet.consult` / `vet.configure`; renamed so every key of the new `vets` catalog group shares its prefix).
- **Phase 3 (2026-11-28, built):** booking. Holds run in a SAVEPOINT against the EXCLUDE constraint (`tsrange(slotStart, blockedUntil)`; the columns are UTC timestamp(3), so tsrange, not tstzrange) under FOR KEY SHARE on the vet row; "Any vet" tries the best 5 vets in turn; the farmer's previous hold expires in the same transaction. After the lock the hold / reschedule / late capture re-read the vet's rules, time off and holidays from Postgres, so a booking that waited for an availability edit can never land outside it (#38). Fees go through payment-service purpose `VET_SERVICE` + new `referenceType` (own migration for the enum value, #17); vet refunds use the existing refund pipeline with `referenceType` / `referenceId` instead of an order (refunds.orderId is now nullable, CHECK exactly one). Events use the shared outbox + relay (the realtime `vet_outbox` comes with chat in phase 4). Defaults: `bufferMinutes` 0 (above 0 the following back-to-back slot is not bookable), instant fee setting `instantFee`. Telephony settings are `VET_TELEPHONY_*` because call-service owns the shared `TELEPHONY_PROVIDER` and needs a real vendor in prod. Media purpose `vet_clinical` is the only private purpose that accepts MP4 (≤ 50 MB, stored as uploaded; transcoding is Future). `context.rxId` / `repeatPlanId` answer 404 until phases 5–6 create those rows.
- **Phase 4 (2026-11-28, built):** chat. PostgreSQL is the store (gap-free seq under the conversation lock, `clientMessageId` replay, `afterSeq` sync, `/me/chat/sync`); `vet_outbox` → relay → Redis Stream hub (at least once; clients dedupe and detect gaps). Offline push = a 20 s BullMQ job `unread_{conv}_{user}` that re-checks access and re-enqueues when more arrived.
- **Phase 5 (2026-11-28, built):** clinical notes (final = immutable by trigger, addenda), follow-ups, summary + PDF, workspace, patients; prescriptions (quote, warnings with acknowledgement, HMAC-signed issue over canonical JSON, frozen columns by trigger, supersede / cancel never blocked, PDF + QR verify, medical record), templates, outside prescriptions (reviewer ≠ uploader).
- **Phase 6 (2026-11-29, built):** Rx commerce. Add-to-cart rounds to one pack size per Rx line (a reservation is one row per checkout + line; mixing sizes is Future) and substitutes the same molecule + strength + form when out of stock. Reservation saga in `vet_rx_dispenses`: reserve under FOR UPDATE (cap = prescribed + one smallest pack, per cycle for auto-repeat; idempotent per checkoutRef, UUIDv5 of user + Idempotency-Key), commit, release, reverse once per event, sweep. A commit on a cancelled / superseded / expired Rx, or over the cap, refunds the order line automatically (job `rx-line-refunds` → order-service; shipped or refused → MANUAL in the admin queue). Auto-repeat: the cycle order is created when the farmer taps Pay (reservation lives until the cut-off; unpaid → SKIPPED); stopping a plan is a saga (CANCELLING → unpaid cycle orders cancelled in order-service → CANCELLED; a paid order is left alone; retry job). Withdrawal tracker (a late or missed dose moves the safe dates; share link = SAFE_DATES token without farm data), reminder pop-up.
- **Phase 7 (2026-11-29, built):** labs. Pickup capacity is `booked + 1 WHERE booked < capacity` and is given back exactly once (`slotReleasedAt`). Vet requests hold the place until the farmer consents (48 h, always before the slot). Results: maker enters, a different checker releases. A rejected sample → free re-pickup or refund. Permission `vets.labs` (GLOBAL).
- **Phase 8 (2026-11-29, built):** reviews (one per completed consult; hide / unhide adjust the rating totals exactly once), reports (vet performance, fee statement, antimicrobial use; warehouse-scoped staff see their own vets only), doctor stats, notification-service rules + 21 templates.
- **Farm access revocation (#11 / #45):** farm-service has no delegates or ownership transfer yet, so there is no `farm.access_revoked.v1`. vet-service consumes the existing `farm.facts_changed.v1` instead: cached decisions are forgotten at once, sockets of anyone who may have lost access are kicked, and every frame, push and request re-decides live. Participant rows are not written from the event, so an out-of-order snapshot cannot lock the true owner out.
- **Deviations from the plan (phases 4–8):** cycle orders are created at Pay, not 3 days ahead by a job; one pack size per Rx line; a post-confirm return is seen only as `order.cancelled` (there is no return event yet); PDFs are rendered on request from immutable snapshots instead of stored; OTP-style masked call and video stay as planned (VOICE mock in dev, off in prod; VIDEO Future). Future / null until a source exists: vet reply time, consignment number, product images in the order context, shed history, follow-up reminders, cycle delivery notes, WhatsApp.
- **Deviations from the plan text:** no VET role is seeded (auth seeds only `super_admin`; roles are made in the admin panel, and doctors get `vet.consult` there); permissions, settings, the realtime outbox and the doc-number counters arrive with the phases that first use them (no placeholder code). Migration `20261226100000_vet_service_flocks` is applied to the local DB (5433) only, not Neon.

### D-84 · Accounting module: own ledger, no purchased API (user, 2026-12-23)

**Decision (user, 2026-12-23, plan rev 6):** FarmX builds its own accounting inside the admin panel, following
the client's _FarmX Accounting System_ PDF. Nothing is purchased: vendor payout, IRN and e-way bills stay manual.

- **Service:** accounting-service :3021, the only writer of the ledger (`docs/accounting/README.md`).
- **Exception to D-82:** accounting entries are never approved by their maker, **Super Admin included**
  (also a database check). Reopening a locked month needs the Managing Director role itself.
- **Test books first:** the ledger is a test until the accountant has checked one real month. Until then the
  accountant's present books stay the legal books. LIVE is one-way.
- **Fixed roles:** `managing_director` and `chartered_accountant` come from `db:seed`.
- **E-way bill numbers:** 12 or 14 digits everywhere, because GSTN moves to 14 on 1 January 2027. The gate and
  the vendor's delivery papers also take a consolidated number (EWB-02): 10 digits, 11 from that day.
- **Vendor paid only after delivery (first part of step 2):** a payable enters a payout run only once it is due.
  It is due at delivery, for the delivered units (`docs/vendor/README.md`). The default title trigger is unchanged.
- **Invoice before the truck leaves (step 2):** the invoice, its accounting draft, the e-way number and the IRN are
  checked at the gate. Sale and purchase post together when the goods leave. A voided invoice is reversed by a credit
  note only, never also by an IRN cancellation.
- **Vendor side (step 3):** the vendor invoices FarmX per daily bill (IST day and FarmX GSTIN), not per period. A wrong
  or missing invoice holds only the GST, never the value of the goods. This replaces the D-79 rule that a
  mismatch holds the payout run.
- **Vendor bank accounts:** every change, the first account too, is a request that a second person approves after
  calling the vendor on the known number. This replaces "refused while a run is in flight" (D-77).
- **Money leaves with two people (exception to D-82):** payouts, bank changes, returned payments and reversals are
  never approved by the person who made them, Super Admin included.
- **Offers:** a promotion says who pays for it, FarmX or one vendor. The vendor's part lowers the purchase price.
- **TDS on goods** is a dated rule in accounting-service, off until the accountant decides.
- **Returned and lost goods (step 4):** the vendor's sale is taken back only when the unit goes back to the vendor's
  stock or the vendor is at fault. Otherwise the vendor keeps the money, once, and the unit stays in stock at ₹0
  (`LOSS_BOOKED`). This replaces the D-77 rule that every received return reversed the vendor's sale, and the
  vendor charge for a write-off (the vendor had already lost the goods).
- **Lost and short deliveries** are cases with two people: one says who bears it, an approver confirms.
- **Six months (step 4):** counted from the vendor's challan, no extension. This replaces the D-79 "extend" choice.
  Vendor-owned goods go back on a delivery challan, not with a debit note.
- **All other money (step 5):** services, ads, wallet, drivers, own stock and transfers post from the feeds of their owners.
  Bills, payments and other sales are entered in accounting and need a second person; a bill payment needs a maker, an
  approver and a payer, and the approver is never one of the other two, Super Admin included.
- **Ad bonus after the paid money:** a booking uses the wallet's cash first and the bonus only for the rest; a card
  payment uses a bonus only when no paid money is left. This replaces "bonus first" (D-73). GST at the top-up is a switch on
  the rate card, off until the accountant decides.
- **Driver payouts (exception to D-82):** nobody approves or pays their own statement change, Super Admin included. A payment
  the bank returned is confirmed by another person and paid again with a new UTR.
- **Stops:** STOP A (written answers of the accountant and the client) was waived for development by the user on
  2026-12-23: every open question is a dated setting with a safe value, and the answers are still needed before the
  ledger goes LIVE. STOP B (the accountant checks one real month) stays.

### D-83 · Warehouse: maker-checker removed or made conditional (user, 2026-12-22)

**Decision (user, 2026-12-22):**

- **No maker ≠ checker (any role):** quarantine investigation decision, quarantine write-off (QA,
  finance and reject; no "third person" either), transfer claims, weighbridge weight approval and hold
  resolve, putaway override, label reprint, pack-material (packing setup) requests, fulfilment
  exceptions (delivery-failure decision and W15 approval). The permission checks stay.
- **Level 2, conditional:** stock adjustments, receiving claims (variance, debit note, disposal) and
  RTV need the supervisor / tier permission; a second person only when the Approval Matrix tier is
  2 or higher (RTV uses the DEBIT_NOTE subject with its units and value). Super Admin stays exempt (D-82).
- Default tiers unchanged: only STOCK_ADJUSTMENT has a tier 2 (50 units / 5 % / ₹50,000); an admin adds
  tier 2 to RECEIVING_VARIANCE / DEBIT_NOTE in Approval Rules to switch the second person on there.
- Everything else (GRN approve, short-pick resolve, POD override, status-rule proposals, restock,
  compliance, consignment, cold chain, valuation, accounting, gate material pass) keeps maker ≠ checker.

### D-83 · Admin sets the selling price in product-service (user, 2026-12-22)

- **Problem:** `pricing.price_changed.v1` had consumers but no producer, so a new product never got a selling price and could not be bought.
- **Route:** `POST /admin/catalog/products/:id/variants/:variantId/price` `{ sellingPrice, reason }`, permission `pricing.approve` (sensitive), audited as `variant.price`. One step, effective at once; no draft or schedule.
- **Rules:** selling price ≤ MRP, and the MRP cannot be lowered below the selling price (422). Placed orders keep their price.
- **Sequence:** `max(now in ms, last + 1)` per variant, so it beats prices imported earlier. A future pricing-service must continue above it and take over the event.

### D-82 · Super Admin is exempt from maker ≠ checker (user, 2026-12-21)

**Decision (user, 2026-12-21):** a caller whose token roles hold `super_admin` (always GLOBAL) may
approve, reject, post or release an item they made themselves. Every other role keeps strict
maker ≠ checker with the same 403 / 409 errors.

- **How:** `isSuperAdmin()` in `@farmx/common/auth`. Each service actor / caller carries
  `roles` from the token (`actorOf` / `callerOf` / `staffOf`); every same-person guard reads
  `… && !isSuperAdmin(actor)`. An actor built without `roles` (jobs, internal calls) stays strict.
- **Only the maker side is exempt.** Subject-of-record checks stay strict for everyone: own farm
  (owner), own vet application / account, own credentials, self-referral, outside Rx reviewer ≠
  farmer, and the auth-service self-lockout guards.
- **DB:** the CHECK backstops that compared people (wallet / ad adjustments, ad rate cards,
  delivery-rate publishes, vet lab release, membership publish) are dropped or relaxed by migration
  `20261231600090_super_admin_sod_exempt`; the rule lives in the services only.
- Audit rows are unchanged (the actor and the item maker are both recorded, so a self-approval is
  visible); no extra override flag.

### D-81 · FarmX Vet app on real APIs + spec v1.1 (plan rev 2, 2026-12-21)

**Decision (user, 2026-12-21):** build every API the FarmX Vet app (`farmX-Vet/`, React Native,
Android first) uses, plus all spec v1.1 extras (`Documents/FarmX_Vet_Technical_Specification_v1.1.pdf`),
in 14 phases. STOP B comes after P1 + P2 + a P3 pilot slice; P3–P14 then run back to back. Neon
migrations, deploys and server writes each need a separate OK.

- **Socket.IO for both apps** (supersedes the D-63 "no Socket.IO" choice). Postgres stays the
  message log (gap-free `seq`); Socket.IO is only the transport. The legacy `/v1/vet/chat/ws` runs
  alongside until the farmer app has moved and its metric has been 0 for 14 days.
- **`VET` user type**, phone OTP with `app: 'VET'`; the account is made on the first verify; a phone
  of another user type gets the generic "invalid or expired code". `VET_SESSION_DAYS` (30) with
  refresh bound to the device. INTERNAL web-panel vets keep working.
- **Calls: Agora RTC** for VOICE and VIDEO (Exotel PSTN fallback, recording off, a new media key per
  session sent only to the two participants). At most 3 unanswered rings per caller per consult
  **per mode** (VOICE and VIDEO counted separately).
- **Applications stay one flow** (`applications` feature): DRAFT → SUBMITTED → UNDER_REVIEW →
  NEEDS_CHANGES → APPROVED | REJECTED | WITHDRAWN. The farmer route `POST /vet/applications` answers
  410 `MOVED_TO_VET_APP`. A pending farmer-app application is approved with a different vet-app
  phone and an invite (`users.phone` is unique). The 30-day wait applies after REJECTED only; a
  WITHDRAWN application reopens as DRAFT at once. PAN / payout account are needed only before the
  first statement (P11), signing enrolment only before the first prescription (P6).
- **Vet kinds:** `VetKind` WAREHOUSE renamed in place to FARMX; COMPANY added in its own migration
  (a new enum value cannot be used in the transaction that adds it).
- **Delete account for VET users** uses the existing auth deletion flow and events (no new auth
  events): `user.status_changed.v1` puts a linked vet on hold or lifts it, `user.deleted.v1` makes the
  vet INACTIVE and anonymous and redacts that user's applications; signed prescriptions, notes and
  statements stay as legal records. The Play Store web path is the published support-service
  `ACCOUNT_DELETION` legal page (`GET /v1/legal/ACCOUNT_DELETION/page`) plus the agent intake.
- **Timers** are BullMQ delayed jobs with fixed ids; ids never contain `:` (BullMQ 5.81.5 throws).
- **Spec ch. 30 defaults** accepted: vet ≠ farmer phone, freelance FEE_SHARE 80/20, weekly MANUAL
  payouts with UTR (RazorpayX after CA sign-off), farm discovery opt-in, distance = straight line ×
  1.3, admin-set fees, 50 % on farmer no-show, radius 15 / 30 km (cap 50), locked quantity for
  VACCINE / ANTIMICROBIAL / RX_DRUG lines, company-vet visits free by default, vendors never see
  prescriptions, no promotions on vet screens, AI credits expire after 365 days, ai-service :3021.
- **Out of scope:** feed formulator (waits for the owner's document); anything Telugu. iOS VoIP /
  CallKit code sits behind `APNS_ENABLED=false` (no iOS project yet).
- **P1 built (2026-12-21):** auth VET login; vet-service onboarding (`/vet/onboarding/*`: options with
  declarations, draft with If-Match, documents, submit, withdraw, invite + accept), admin claim /
  request changes / approve (+ invite phone), invites (create, resend, revoke), registration renewal
  (`me/registration-renewal`, admin verify / reject), app access (suspend / restore), account events,
  events `vet.application_submitted.v1` / `vet.application_decided.v1` / `vet.registration_expiring.v1`
  (no consumer until P2); support legal page; admin screens; vet-app sign-in, apply, status, invite,
  delete and restore account (app `DATA_SOURCE` stays `mock` until P3). Migrations
  `20261231600000`–`20261231600080` local only (not Neon).
- **P2 built (2026-12-21), with these deviations from the plan:**
  - **No `@socket.io/redis-streams-adapter`.** Socket.IO sockets join the existing
    `@farmx/infra/realtime` hub as room members, so one Redis stream fans out to Socket.IO and
    legacy sockets alike, with the same audience / except rules. Room removal across replicas uses a
    hub `leave` message sent through the outbox (`room.leave`), in place of the adapter's
    `socketsLeave`. One fan-out path instead of two; the trade-off is that Socket.IO's own
    broadcast API is unused.
  - **Sync indexes are equality-first** (`(vetId, updatedAt)`, `(farmerUserId, updatedAt)`):
    every sync query filters one owner and ranges on time, so the owner column leads. This is an
    exception to the "range column first" habit.
  - **Invite SMS moves to P7**, with the SMS DLT adapter. Until then an invited vet sees the invite
    after signing in with that phone.
  - **Vet-app FCM registration moves to P4**, with the call packages (it needs
    `google-services.json`).
- **P3 built (2026-12-22), with these choices:**
  - **Screen reads are a separate feature, `vetapp`** (`/v1/vet/doctor/app/*`). It answers in the
    app's own shapes (pure mappers, unit tested), so the app maps nothing. It reads other features
    only through their `index.ts`, in batches (no N+1). The older doctor routes stay as they are
    for the web panel.
  - **Caches:** home `todo / week / critical` 15 s (live, next, queue and today are always fresh),
    analytics 60 s per (vet, days), medicines 600 s. Analytics is the app's `analyse()` ported to
    the server on IST days.
  - **One queue room for every vet.** `queue.request` goes to `vet-queue`; the app shows it only
    when the mode is one of its own and it is not hidden. Per-mode rooms are left for when load
    shows a need.
  - **A lab test can be requested without a consult** (`farmId` instead of `consultationId`):
    the farm must be the vet's patient (patient window), and the farmer comes from farm-service.
  - **Lab rows:** one app row per test. The first keeps the booking id; the others are
    `{bookingId}#{n}`, and `seen` strips the suffix.
  - **The bell takes its type from `data.entityType`.** The inbox has no template key; add one to
    `InboxItem` when a notice type needs it.
  - **Rx warnings → acknowledgements** are matched by the quote's line product name, then by
    type, because the app keys reasons by `type:medicine:other`.
  - **Outcome saves** retry once with `details.currentVersion` on a version conflict.
  - **Outside prescriptions:** `issuedBy` and `medicines` are blank (Future): the upload has no
    parsed fields yet (P13 extraction).
  - **Medicines:** `inStock` is always true (Future: stock per node); the catalogue comes from
    product-service's internal clinical catalogue, up to 10 pages.
  - **App tests stay on sample data** (`jest/setup.ts` pins `DATA_SOURCE` to `mock`); the API
    mapping is tested with plain functions, and `npm run check:api` in `farmX-Vet/` checks every
    repository method and path against the extracted routes.
  - **`minAppVersion`** is read from `/app/config`; the update prompt comes in P14.

### D-80 · Delivery fee engine + multi-warehouse sourcing (PDF 18 Dec 2026, plan rev 3, 2026-12-18)

**Decision (user, 2026-12-18):** replace the flat env freight (₹495 if cold, else ₹0) with a
distance / weight / vehicle fee and lowest-cost warehouse sourcing, in 8 phases, with stops after
phases 3 and 6. All PDF defaults are accepted: minimum ₹49 before GST, cost-recovery pricing, free
delivery from ₹2,999 up to 25 kg and 50 km with no cold items, 60% failed-delivery fee after a
warehouse check, partial fee refund when FarmX cancels part of an order, and GST 18% / SAC 996511
behind a setting until the CA rules. There is **no paid subscription**: the delivery benefit is a
membership-tier rule (wallet-service FREE_FREIGHT gains a mode, kg/km limits and a monthly quantity).

- **Pure calculator** `@farmx/infra/delivery` (no I/O, paise). Same pattern as `@farmx/infra/routing`.
- **logistics-service owns the rates**: draft → publish → a second admin approves. Full snapshot
  event + chunked lane events (≤1,000 lanes; `laneVersion` per warehouse; unique chunk receipts).
  Consumers keep version-guarded read models, so a fee never needs an HTTP call.
- **Fee warehouse** = the nearest ACTIVE warehouse that serves the PIN, from order-service's own
  `order_warehouses` copy, in the seller state until phase 7. Pause and daily caps affect sourcing
  only, so the fee does not move during the day.
- **Coverage beyond 5,000 PINs**: a warehouse may serve all PINs (`servesAllPins` +
  `allPinsPriority`, default 900); its own PIN rows still win. `candidatesForPin` = coverage ∪ serves-all.
- **GST**: `interState` = delivery address state ≠ seller state (farm state stays for offer rules);
  IGST = 2 × round(t × r ÷ 2) so the total never depends on the supply type.
- **State codes** are 2-digit GST codes everywhere (`37` = AP), including `logistics_pincode_geo`.
- **Backfills** (one-time, idempotent): (1) `backfill:variant-shipping` in order- and
  inventory-service reads product-service `/internal/products/variants` (100 ids, keyset; a row
  with newer facts is skipped); (2) `backfill:warehouses` in warehouse-service re-emits
  `warehouse.upserted.v1` + `warehouse.coverage_replaced.v1` at their current versions through the
  outbox (new consumers fill, old ones skip); (3) `pincode-geo:import -- <csv>` in logistics loads
  India Post centroids (averaged per PIN, India bounding box, ADMIN corrections kept), then lanes are
  rebuilt (phase 3).

**Phase 1 (2026-12-18, built):** weight + pack dims in the order and inventory variant
projections; warehouse `servesAllPins` / `allPinsPriority` (+ `gstin`) on the warehouse and in
`WarehouseUpsertedV1`; inventory candidates UNION; order-service `warehouse.upserted.v1` binding +
`order_warehouses`; logistics warehouse / coverage copies + `logistics_pincode_geo`; the three
backfill scripts; product admin filter `missingShipping` and compliance `warnings[]` (rule
SHIPPING, never blocks publishing). Migration `20261231530000_d80_p1_delivery_data`: local 5434 only.

**Phase 3 (2026-12-19, built):** the fee engine, behind `DELIVERY_ENGINE_ENABLED` (default off). With it
off, with nothing published, or with no lane to the PIN, the old env freight rule still prices the order.

- **Rates are drafts until a second admin approves.** One PENDING publish at a time; the snapshot is
  frozen when it is asked for; a published version can never change or be deleted (DB triggers).
  Whole-list saves (courier, bulk) carry the list version, so a second saver gets 409.
- **Lane rules are the exception:** road factor and delivery-day settings are not part of a publish;
  changing them rebuilds the lanes at once (a lane is measured data, not a price).
- **Orders keep their price:** `freightBreakdown` (parts, km, weights, FarmX shipment cost) and
  `freightRateVersion` are stored on the order. Buyer views never carry FarmX's cost.
- **Partial cancel (buyer or staff):** the fee is repriced on the kept units with the order's own rate
  version and km; the difference + GST is refunded; free delivery stays free. The invoice then bills
  the lower fee. Freight already on a live invoice is not refunded: cancelling is refused once goods
  leave the warehouse, so a freight credit note is Future.
- **Do not turn the engine on in production before phase 4:** normal delivery is ₹0 today, and the kg / km
  limits on free delivery arrive with phase 4.
- Migration `20261231540000_d80_p3_delivery_rates`: local 5434 only. Go-live order: migrations →
  `db:seed` (3 permission keys) → backfills 1–2 → `pincode-geo:import` → `lanes:rebuild -- --all` → enter and
  publish rates → flag on.

**Phase 4 (2026-12-19, built): free-delivery controls.** A SHIPPING offer can be free, ₹ off or % off
with a cap, and is limited by kg, road km, cold items and a monthly ₹ budget.

- An unknown weight or distance never passes a limit (fee engine off, no lane).
- The budget is spent in the order transaction (conditional UPDATE) and given back when the order is
  rejected, cancelled or failed. Used up → the offer stops and the buyer sees the new total (409).
- A second admin activates a SHIPPING offer (PDF p.18); a live one is paused before its limits change.

**Phase 5 (2026-12-19, built): cheapest warehouses.** Inventory plans the cheapest set of at most three
warehouses: FarmX cost of each shipment + handling per extra shipment + a penalty per later day.

- Paused and over-cap warehouses are never used. An admin routing rule still wins; LOWEST_COST is a rule
  option and the default fallback. A snapshot published with another fallback keeps it until republished.
- One shipment per warehouse and temperature group. The existing `coldRequired` column is the group, so no
  new column: the unique index is `(orderId, warehouseId, coldRequired)` on open shipments.
- The plan with its cost is stored on the reservation (`plannedShipments`), copied to
  `orders.freightBreakdown.shipments` and to the shipment. Buyer views never carry the cost.

**Phase 6 (2026-12-19, built): membership delivery benefit.** FREE_FREIGHT is free, % off or a fixed fee on
the normal part of the fee; the cold part is paid in full unless the tier sets `coldPercentBp`.

- With a `quantity` per period it is counted (new period MONTH = IST calendar month), then
  `afterQuotaPercentBp` applies. A cold-only order uses none.
- **Only the largest saving applies**, and a tie goes to the admin offer, so no member delivery is used.
  This replaced "member first" for the env rule too.
- **Counted before the order exists**, under the order id derived from the Idempotency-Key. A retry after a
  crash replays the same use and is priced as the first try (`benefits/:userId?refId=`).
- **Given back** in the checkout's error path at once; by `order.rejected|cancelled|failed.v1` (FULL) after
  commit; and by a wallet job every 15 min for uses older than 30 min whose order does not exist or is
  closed. Order-service never calls wallet inside a transaction.
- Nothing changes for buyers until membership is launched (M6, separate approval).
- Migrations `20261231550000` … `20261231570100` (D-80 P4–P6): local 5434 only. After the deploy run
  `lanes:rebuild -- --resend` once.

**Phase 7 (2026-12-19, built): depots in other states.** A warehouse in another state is used for the fee
and for sourcing once it has its own GSTIN; without one it stays out.

- **Tax per shipment:** each invoice uses the GSTIN, state and address of the warehouse the goods leave
  from. CGST + SGST or IGST = that state against the delivery address. The total is the same either way.
- **Own number series per GSTIN** (`FX/…` company, `FX36/…` state 36), without gaps per registration.
  One GSTIN per extra state. A GSTIN with another PAN or of another state blocks the invoice.
- The delivery fee is billed on the order's first invoice. If a shipment moves to a warehouse with another
  GSTIN, its invoice is voided and replaced.
- Stock transfers between states need their own tax invoice, outside FarmX (CA).
- How to open a depot: `docs/logistics/delivery-fee.md`.

**Phase 8 (2026-12-19, built): real cost feedback.**

- **Vehicle type on vehicles** is `vehicleTypeCode` (the code in the published rates), not an id, so
  warehouse-service needs no call to logistics. Trips show a minimum-route-load hint, never a block.
- **Trip costing** runs daily in logistics (pull from warehouse, last 14 days again each night). Tolls and
  other expenses replace the day's standard tolls. Fuel and repair entries are left out: the cost per km
  covers them, and one fill lasts several trips.
- **Margin report** by month, warehouse, vehicle, PIN or tier. Monthly suggestions (route share, base fee,
  minimum drops) only fill the draft rates; publishing still needs a second admin.
- **Failed delivery caused by the buyer:** the warehouse's second person says so on the return. The charge
  is 60 % of the fee before discounts, at the rate frozen on the order, once per order, never above the
  refund, with its own tax invoice; it can be waived when the return is settled. The cart and the order show it up front
  (`deliveryFee.failedDelivery`). A pay-link for a second attempt is Future.
- **Waiting time** on driver statements: minutes at a stop beyond the free minutes × the card's hourly rate.
  The default is ₹0 (off).
- Migrations `20261231580000`, `…580100`, `…580200`: local 5434 only.

### D-79 · Vendor platform: every vendor-portal API on a real backend, linked to admin and warehouse (P0–P11, 2026-12-15)

- **Scope:** API list rows #1–204, the vendor portal and its admin + warehouse sides. Logistics #273–300 and the Android field app UI are out. Not built: #47 inbound email, #190 telephony webhook, #272. The portal now has no pending ui op (registry gate), and its demo mode keeps only the sign-in.
- **One vendor id:** `WmsVendor.id`, reused by `vendor_profiles`, `AdAdvertiser.vendorId` and VENDOR grants.
  - Two sagas create, link and roll back that id: APPLICATION and ADVERTISER_LINK.
    - Idempotent steps. A run number keys the invite, so a roll back + re-approve sends a new one and a re-run sends none.
    - After 5 failures → `NEEDS_ATTENTION`, then Retry or Roll back.
  - Backfill: an admin route with `dryRun`. GSTIN conflicts → `legacyGstin` + a task. Advertisers link only on an exact single GSTIN match.
- **One owner of identity data:** vendor-service, which publishes a full snapshot `vendor.profile_updated.v1`. warehouse, ads and product apply the newest version and lock the owned fields (`409 OWNED_BY_VENDOR_SERVICE`).
- **Licence coverage per category:** every required type needs a verified, valid licence that lists the category.
  - Uncovered → no new quotations, POs or dispatches. Received stock stays sellable (owner choice 2026-12-15).
  - A listing is suspended only when no covering supplier is left AND there is no sellable stock.
- **Manual everywhere:** every approve, upload and update is done by a person, with reason + audit + SoD (KYC typer ≠ approver).
  - No outside providers: mobile OTP instead of Aadhaar; OTP-confirmed acceptance + countersign instead of eSign; typed KYC instead of OCR; monthly registry tasks; `wa.me`.
  - KYC is kept even when incomplete; deletion only on written request.
- **Data stays with its owner:**
  - warehouse: stock, consignments, expiry, damage;
  - call-service: leads, reps, field;
  - ads-service: ads;
  - vendor-service: everything else, including catalogue checks (deviation from the plan: product-service only serves internal supply reads).
  - The gateway routes `/v1/vendor/<prefix>` longest prefix first.
- **Procurement:** a PO is the warehouse PROCUREMENT refill request; no second PO model. Papers are checked per dispatch, the ASN is idempotent per vendor ref, and the three-way match is per GRN.
- **Invoice mismatch** holds only the unpaid runs in range plus the unclaimed sales; later runs keep paying. P11 found a race: a run made between the invoice's run scan and its hold could take mismatched sales unheld. Run generation now also takes `vendor-invoice:<vendorId>`.
- **Demand:** sales rollups are owned by settlement, because it owns payables. Buyer geo is a side table `vendor_order_geo`, not columns on `vendor_payables`: writing there would take row locks that clash with settlement's `FOR UPDATE NOWAIT`.
  - Seasonal-naive forecast needs ≥ 52 weeks.
  - Territory cells under 25 farms are hidden.
  - A replenishment accept creates a draft quotation.
- **Reports:** XLSX / PDF built by jobs, kept 24 h, downloaded through an authenticated stream (never a bare storage URL).
- **Dashboard:** permission-filtered sections, 800 ms each, Redis 60 s, `null` + `unavailable` instead of an error.
- **Migrations** `20261231520000`…`20261231520901` (+ fix `20261231590000`: damage incident status length) are written, not applied. The owner applies them at the End step (local stack DB + 5434), and Neon only with the owner's OK.
- **Open:**
  - lawyer check (OTP acceptance, KYC retention, lapsed-licence stock);
  - Spaces bucket privacy before real KYC;
  - a real email provider for invites;
  - SMS DLT.

### D-77 · Warehouse Figma v4: transfers, quality & compliance, returns, vendor settlement (new vendor-service :3020)

- **Scope (owner, 2026-12-10/11):** Figma sections 08 Transfers (W12, W21.08), 09 Quality & Compliance (W10 cold chain, W14 quarantine / recall / write-off / RTV, W15 exceptions, W16 sampling, W20 compliance), 10 Returns (W17), 11 Vendor & Settlement (W19, W21.09). The plan was approved after two pasted review rounds. The owner then said to run P0–P9 back to back with no stops (the three planned stops are waived). Built 2026-12-11. Migrations are on the private 5434 DB only.
- **Service ownership:**
  - Everything stays in its owner: warehouse (stock, transfers, cold chain, quarantine, exceptions, warehouse returns, compliance documents, ownership, valuation), quality (recalls), order (returns, credit-note requests, e-invoice).
  - **New vendor-service :3020** with feature `settlement`, the owner's choice over a settlement-only service: money isolation, finance owners, its own failure domain, and the home for later vendor work (master, agreements, `/v1/vendor/*`). It owns no stock: facts come by events + internal reads.
- **Bank data rule (owner, 2026-12-10):** the CLAUDE.md exception for driver payout accounts (D-67) extends to vendor payout accounts. Encrypted (AES-256-GCM, `kid` key set `VENDOR_PAYEE_KEYS`), last 4 + IFSC in clear, masked in lists. The full read is finance-only, audited, and never by the run's approver. Cards and full Aadhaar stay forbidden.
- **Who pays (one fixed map, `quarantine.rules.ts`):**
  - Expiry, ageing and vendor-caused loss of SOR/JIT stock → vendor charge → deduction.
  - Damage or loss in FarmX custody (handling, storage, cold room, transit) → FarmX. For SOR/JIT a **LOSS title event** pays the vendor at the term rate (the list-price snapshot for commission terms).
  - K5 (#50) = FARMX-owned write-offs at cost + SOR/JIT loss at the LOSS payable ₹ (`sorLossValue`, federated from vendor-service).
- **One cost:** `valuationService.unitCosts` (latest monthly WAC, else last accepted PO price, ex-GST) values write-offs, RTV debit notes, transfer documents and K5. Valuation snapshots compute WAC and FIFO monthly; review → lock by another finance user.
- **Title (W19.03):** ownership rules are versioned (maker `vendors.manage` → checker `vendors.approve`) and take effect at approval (future-dated rules are Future). The trigger is RESERVATION / DISPATCH / DELIVERY / FULFILMENT (default FULFILMENT, BL-10).
  - `ShipmentFlow.move` writes TRANSFER title events in the same transaction.
  - Cancel, RTO and return receipt write REVERSAL.
  - Unique (sourceType, sourceId, eventKey).
  - SOR ageing anchors on `firstReceivedAt`.
- **Settlement (`docs/vendor/README.md`):**
  - Payables per title event. Terms are versioned (variant beats ALL), with RATE or COMMISSION basis and GST on the net. Prices are snapshotted.
  - Daily run per vendor at the IST cut-off: advisory lock + unique (vendor, day); net ≤ 0 skipped.
  - Approval: approver ≠ submitter. Dual control (Super Admin) at or above `SETTLEMENT_DUAL_CONTROL_PAISE`.
  - **Manual payout** recorded with a unique UTR; payer ≠ approvers.
  - Reversals: Super Admin, netted in the next run. Statements are immutable (PDF / CSV).
  - Exposure alert once per day. TDS / TCS `NOT_AVAILABLE` until CA sign-off.
  - W19.09 vendor portal = admin preview only.
- **One release path:** quarantine release needs a decided investigation and non-assignable `inventory.quarantine_release` (Super Admin). The quality-service RELEASE of QUARANTINED takes the same key plus an investigation ref (`quality.deviation_close` is not enough). The generic stock release from QUARANTINED is Super Admin with no open hold (409 `RELEASE_VIA_HOLD`). RECALLED stays terminal.
- **Recall (BL-20):** opening REC- quarantines at once. Super Admin approve (≠ initiator) applies RECALL and sends notices; reject keeps quarantine. A manual RECALL decision gets 409 `RECALL_VIA_CASE`.
- **Exceptions:** one register (EX-) for W3.11, W9.04, W12, W15, W17 and W19 flags. The SLA counts working minutes on the W2.09 warehouse calendar (fallback Mon–Sat 09:30–18:30 IST). Escalation rides the existing 5-min alerts sweep, not per-case jobs (deviation). An open COMPLIANCE exception blocks the linked document (409 `COMPLIANCE_FLAG`).
- **Transfers:** dispatch = PICKING, and stock leaves AVAILABLE at pick. It does not go to RESERVED (deviation: RESERVED is sellable for ATP).
  - Trip depart needs READY + an issued document + an e-way no. when above the threshold.
  - Same GSTIN → delivery challan; different → stock-transfer invoice (CA sign-off on value); missing → 409.
  - Claims move transit loss in stock (FarmX-borne).
- **Cold chain:** our own IoT ingest on its own gateway prefix `/v1/iot/coldchain` (device key `kid.secret`, sha256, rotatable). Readings are partitioned monthly; the hourly rollup is fed only from inserted rows, so a replayed batch adds nothing (MKT stays exact). Excursions escalate with delayed jobs; HOLD opens W14 holds. Coolant packs are counted, not tagged, so verify cannot refuse one stale pack: the packing spec shows conditioned stock instead (coolant tags are Future).
- **Returns:** RET- by staff (the customer-app request is Future).
  - The warehouse publishes one versioned snapshot `warehouse.return_updated.v1` instead of the planned received / inspected pair (deviation: newest wins, no ordering issue).
  - One credit-note path: CNR approve issues `creditForShipment` + a refund (source RETURN) in one transaction.
  - Biological restock = Super Admin.
- **Compliance:** licence / Rx rules become versions (the old registry table was dropped after backfill; `PUT /compliance/registry/:key` was removed). There is a buyer licence register and an e-way register (Part-B, extend). E-invoice provider is `off` (prod) or `mock`; real IRP / NIC is Future.
- **Notifications:** exception, cold excursion, SOR return due (warehouse app) and exposure alert (admin app) reuse the `warehouse.alert_raised` template, so there is no template migration.
- **Panel:** new defs `coldChain`, `quarantine`, `returns`, `compliance`, `vendorStock`, `settlement`, plus `ColdRoomPage`; 22 new Approvals Inbox queues. D-76 tiles #21, #47 (K2), #48 and #51 are live from vendor-service (12 Future metrics remain); #50 adds `sorLossValue`. `check:api` has 0 unbound ops.
- **Speed:** in-process p95 on 5434: 36 warehouse D-77 reads ≤ 47 ms one at a time; settlement reads ≤ 23 ms (`d77.p95.db.test.ts`, `settlement.p95.db.test.ts`).
- **Lessons:**
  - Never read through the pool while holding a row lock (10 parallel transactions starve the pool).
  - Raw SQL against `timestamp(3)` must compare with `now() AT TIME ZONE 'UTC'` (Prisma Date params are already UTC wall time).
  - `withPrismaErrors` hides P2002, so code that returns a specific 409 must see the raw unique violation.
- **Open:**
  - Neon migrations `20261231430000` … `20261231500000` + `db:seed` (need an OK).
  - CA sign-off: STI value, commission GST, TDS / TCS.
  - Live browser check and load run.
  - The admin guide coverage backlog (pre-existing).
  - Future items are listed in `docs/warehouse/README.md` D-77 and `docs/vendor/README.md`.

### D-76 · Marketplace metrics (farmX-matrix.pdf): federated, one definition, K tiles

- **Scope (owner, 2026-12-10):** all 75 metrics and 11 platform KPIs of `Documents/farmX-matrix.pdf` in the admin panel, each in its own section, the dashboard as the K-tile console home. Plan approved after two review rounds; P1–P2 then Stop B (browser check), then P3–P9 back to back.
- **Federated:** each metric is computed once, in the service that owns its data, under `GET /v1/admin/<area>/metrics/<group>`; the dashboard and the section page read the same answer. Shape: `@farmx/common/metrics` `MetricValue` (value, previous, change, numerator / denominator, target, state). No analytics service.
- **States (owner):** leaf = target met, maize = up to 5 points short, danger beyond; K5 (₹0 write-off) is leaf only with no write-off. Not in the PDF. Shown as a dot + word (On target / Near target / Off target / No data).
- **GMV (owner):** published unit price (list, tier or member, before offers and coupons) × (qty − cancelled qty), without GST and freight, of paid orders that are not REJECTED / CANCELLED / FAILED, by the IST day of `placedAt`. Stored as `orders.cancelledGross` (recomputed from the lines in the cancel transaction, under the order lock) so GMV = `itemSubtotal − cancelledGross` is read live from one covering index; no nightly facts table (deviation from the plan's `order_daily_facts`: exact, real-time, no job). Returns come off when the Returns module exists. `orders/stats` and `reports/sales` switched to it.
- **K1:** `orders.priceVerified` = every stored line matches a LIST / TIER / MEMBER line of the stored `priceTrace` at the charged unit price; set in the checkout transaction, backfilled by migration. No job (no per-minute polling); orders never checked (null) are left out of K1, not counted as failures.
- **Future tiles:** a metric whose source module is not built shows "Not available yet — waiting for <module>" to holders of the permission that module will use (`has(key)` in the panel); later-phase metrics stay hidden until built. 16 Future: take rate, revenue mix, CAC, unit economics, vendor / farm NPS, settlement exposure, wallet share, K2, settlement lag, reversals, K11, sales calls, K15, lead conversion, offline sync.
- **Panel:** `features/metrics/registry.ts` holds every metric (PDF formula + exact rule, refresh, KPI, live API + tiles + drill, or Future reason, or phase); its test checks the 75 rows, one state each, and that every drill filter exists on the list API. Tiles link to the list behind them (`/orders?inGmv=true…`, `?priceVerified=false`), whose CSV export already exists. All panel dates in IST.
- **P3 (2026-12-10):** farms, cohorts, liquidity, K4, K9, blocked Rx in order-service; farm IDs (farm-service), consult → Rx / Rx → cart (vet-service), support load (support-service).
  - Rollups `order_farm_months` + `order_farm_firsts` rebuilt whole by a nightly BullMQ job (01:30 IST, advisory lock, boot run per day); farm GMV = line GMV per IST month of `placedAt`.
  - Territory (#35) = delivery-address district + the order's primary node (most lines, then most qty, then lower id) stored as `orders.nodeId` at reservation commit; no pin→node projection (deviation: the committed reservation is the real node).
  - K4 pharma = lines with `rxRequired` or under `order_settings.pharmaCategoryIds` (`categoryPath` copied onto the line at checkout); K9 links a ticket through `support.ticket_created.v1` `orderId` → `order_support_links` (earliest ticket kept).
  - #64 blocked Rx: `cart_rx_blocks` (one row per user × variant × IST day), routed when `vet.consultation_status_changed.v1` carries the variant (BOOKED / WAITING within 7 days). Aggregate only: no list drill.
  - #73 support load reads the order count over an internal HTTP route (`/internal/orders/metrics/order-count`); failure → null, never a wrong ratio. One-off cross-service backfills (`orders.nodeId`, ticket links) ran inside the migration's guarded DO block.
  - Channel split / ads attribution (#2) moved to P7 with the ads metrics (built in P9).
  - Panel: Customers › Farm Metrics, Retention (heat grids drill to Farms by Spend), Farms by Spend; Prescriptions › Rx Metrics; Support › Service Overview; Products › Liquidity. Dashboard K row: K1, K4, K9.
- **P4 (2026-12-10):** fulfilment (#36–45, K6) in warehouse-service; cold chain (#63) and driver pay in logistics-service.
  - Per-order facts in `warehouse_order_daily` (one row per complete order, grouped from shipment rows), rebuilt for the last 35 days by the existing daily rollup job under an advisory lock; today is computed live. No columns on `warehouse_orders` (delivery locks the shipment first, so writing the order there could deadlock).
  - Complete order = no open shipment and no OPEN backorder; it counts on the IST day of its last delivery. On time = last delivery ≤ the original `promisedBy` (a rescheduled slot never moves it).
  - Fill rate is over completed orders (complete at first allocation: no backorder, reallocation, short pick or SHORTAGE / PARTIAL / ALLOCATION_ISSUE exception). Perfect order = on time × in full × no damage × POD + e-way bill when the value needs one; the returns part waits for Returns.
  - Cancel-before-pick reads the warehouse order copy, not `order_cancellations` (deviation: warehouse owns the pick state).
  - Delivery cost (#44) = warehouse trip costs + logistics driver pay from statements (not REJECTED) per node, joined in the panel registry (`deliveryCostPerOrder`, unit-tested). Pack / weight bands split each trip's cost equally over its shipments and use trip cost only.
  - Node health (#45) = LIMITED days from the status history + the new `WEATHER` hold reason (own migration). Cold chain (#63) = handover temperature readings only (IoT feed is Future).
  - Panel: Reports › Delivery is now a metrics page; the old shipment-counter board moved to Reports › Shipment Counters. Traceability › Compliance (cold chain). Dashboard K row adds K6.
- **P5 (2026-12-10):** COA copy fix + K3, stock risk (#52–58, K14), K5 (#50), vendors (#14–19), market depth (#13).
  - COA copy fix: quality `qa_batch_states.certSeq` is bumped (row lock) on every `quality.batch_state_changed.v1` and sent as an additive field; warehouse `setCertificate` applies an event only when its `certSeq` is newer. Events without `certSeq` apply as before and never lower the stored value. `version` stays the decision lock.
  - K3: `warehouse_shipments.coaComplete` is set at delivery under the shipment lock (all picked batches of SKUs with an active quality policy VALID; null when none needs a COA). Delivered shipments before the migration are backfilled from the current batch copy (deviation: not the status at delivery).
  - K5 = FARMX-owned write-offs of any reason + SOR / JIT write-offs that left DAMAGED or were ADJUSTMENT losses; expired SOR and receiving rejections (`refType 'DSP'`) are out. ₹ at the last accepted PO price per node + SKU; units without one show as "not valued yet". K5 also shows on Clearance.
  - Stock-outs (#58): nightly `warehouse_stockout_days` snapshot (01:00 India time); "stocked" = the SKU moved at that node in the last 90 days (deviation: no stocking plan exists).
  - Vendors: `warehouse_vendor_month_facts` (issued qty × line unit price, by IST month of dispatch), rebuilt for the last 35 days by the nightly job (full history when empty) under an advisory lock. Bars are monthly, not weekly (deviation). Vendor time to first sale = vendor `createdAt` → first issue.
  - #14 SKU part: `order_variant_projections.listedAt` = first active event; counted from deploy (no backfill).
  - Market depth (#13): computed live from service-area PINs × node stock by root category and cached 1 h (deviation: no `warehouse_market_depth_daily` table).
  - Panel: Clearance & Expiry › Expiring & Slow Stock and Vendors › Performance un-hidden; Compliance adds K3 + failed COAs; Liquidity adds depth + #14; dashboard K row adds K3, K5, K14.
- **P6 (2026-12-10):** payment rails (#49), match rate (#12), SKUs / brands + targets + verification time (#16, #22), search-to-fill + zero results (#10, #11).
  - #49 `GET /v1/admin/payments/metrics` (payments.view, cached 60 s): one try = one `providerPaymentId`; success = captured / refunded; wallet-only payments are out; UPI limit failures = failed tries whose error code or reason says "limit". NEFT / RTGS stay Future. Index `payment_attempts (createdAt)`.
  - #12 `GET /v1/admin/inventory/metrics/matching` (inventory.view, cached 1 h): reservations created in the range, any status; primary node = the node holding most lines; a line matches when its whole qty sits at that node. Reads the current lines, so a reallocation counts as its result (deviation). No new index: the query lists every status so the existing `(status, createdAt)` index serves it (deviation).
  - #16 / #22 `GET /v1/admin/catalog/metrics` (catalogue.view) + `GET/PUT …/targets` (catalogue.manage; If-Match version, Idempotency-Key, reason, audit `product.metrics_targets`; single row `product_settings`). Growth compares the SKUs active now that were already listed before the period (deviation: no history of deactivations). `products.approvedAt` is written only by approve (reinstate keeps it), backfilled from the `product.approve` audit rows.
  - #10 / #11 `GET /v1/admin/search/metrics` (catalogue.view, cached 1 h): customer searches only; filled = the same user has a paid order placed within 24 h. New projection `search_user_orders` (from `order.placed.v1` / `order.paid.v1`, 92-day retention in the hourly log job) plus a one-time `backfill:user-orders` script. "Zero results with stock in hand" is NOT_AVAILABLE: the product search index has no stock (deviation, Future). #10 / #11 have no list to drill into.
  - Panel: Reports › Finance is now the #47–#51 page (rails + K5); the old counter board moved to Reports › Finance Counters. Liquidity adds search + match rate; Vendors › Performance adds #16 / #22 and the targets form.
- **P7 (2026-12-10):** ads (#68–#71, K13) and net revenue (#4).
  - `GET /v1/admin/ads/metrics` (ads.view, cached 60 s) reads the Ad Revenue build (one cache entry, key bumped to `revenue.v2` for its new `delivery` totals). K13 = seat-days sold ÷ on offer for all priced placements (P1–P6; P7 messaging has no seats). Fare vs base = realised yield in %, shown against the rate-card clamp (floor / ceiling). Impressions and clicks = capped views / taps of the bookings sold in the dates. Ad orders = `ad_attributions` kind AD, not reversed, by `orderedAt` (new CONCURRENTLY index); ad-to-order = ad orders ÷ taps in the same dates (deviation: not a per-click cohort).
  - `GET /v1/admin/ads/metrics/revenue` (reports.view, added to the ads guard list): net revenue = the ad part only; vendor and lead fees are NOT_AVAILABLE until a fee model exists.
  - Panel: Ads › Overview (first tab), #4 on Reports › Marketplace, K13 on the dashboard.
- **P8 (2026-12-10):** Approvals SLA (#74) for all 31 queues of the Approvals page.
  - **Per-queue routes (deviation from the plan's one `/approvals/sla` per service):** `GET …/<queue list>/sla?from&to`, in the feature that owns the queue, guarded by that list's own permission. One route per service would have needed one permission for unrelated queues (wallet adjustments vs referrals, KYC vs content).
  - **Rule (`@farmx/common/metrics` `approvalSla`):** items are judged by the IST day they entered the queue. Late = decided after the due time, or still open past it. `inSlaPct = inSla ÷ (inSla + missed)`; open items that are not yet due are not judged. `open` / `overdue` count every open item, whatever its entry day. Rows = items that entered in the dates + items still open.
  - **Clock (`@farmx/common/time`, moved from ads; support's copy re-exports it):** Mon–Sat 09:30–18:30 IST minus `SLA_HOLIDAYS` (optional env, comma-separated YYYY-MM-DD; empty today = Future, a business input). Default SLA = one working day (540 min).
  - **A queue's own SLA wins:**
    - order review uses `adminReviewSlaHours` (clock hours, counted in SQL);
    - duplicate farms and compliance cases use the stored `slaDueAt` (new optional `SlaRow.dueAt`);
    - ad review gates use the gate minutes and calendar of the rate card in force (no card: 4 h / 9 h / 9 h clock).
  - **Entry / decision times:**
    - ad gates come from the booking timeline (into the gate status → first move out of it);
    - content: `submittedAt` → first status event out of IN_REVIEW;
    - referrals get a new `heldAt` column (migration `20261231410000_referrals_held_at`, backfilled from `updatedAt` for rows still ON_HOLD; older decided holds are not counted).
  - **Shortcuts (commented in code):**
    - product send-back and failed-refund decisions use `updatedAt`;
    - variances, debit notes and restock requests use `updatedAt` when sent back without a decision time;
    - a later review take-down is not a queue decision;
    - several small tables scan their entry-time range without an index (comment names the row count at which to add one).
  - **Warehouse:** routes are registered for the admin audience only (the warehouse portal has no SLA screen), with the caller's warehouse scope.
  - **Panel:** `Queue.sla` (+ `slaQuery` for the ad gate). The Approvals page shows a strip (closed inside SLA over the last 30 days + waiting past SLA now) and an "x% in SLA · n past SLA" line per queue, for the queues the user can list and whose SLA route they may call.
- **P9 (2026-12-11):** #2 channel split, final dashboard, role test, docs, perf.
  - **#2 ad-click / sales-call channel (moved from P3, missed in P7, built here):** ads-service publishes `ads.attribution_changed.v1` (the order's full attribution snapshot) after attributing an order and after each cancellation reversal. Both take a per-order advisory lock first, so snapshots leave in commit order (this also closes an old race where a reversal could miss rows being attributed at the same time). A repeat attribution run adds no rows and sends nothing. Launch backfill: `republish:attributions`.
  - order-service `order_ad_lines` (migration `20261231420000_order_ad_lines`) keeps the newest snapshot (advisory lock; an older `occurredAt` is ignored). On write it stores the line GMV credited (min(attributed qty, qty − cancelled) × published unit price), plus the order's `placedAt` and channel. `gmvDays` therefore moves that GMV from the order's channel to AD_CLICK / SALES_CALL without joins.
  - **Orders are not split:** each order stays in the channel it was placed through, and AD_CLICK / SALES_CALL rows carry GMV with orders 0. Totals are always exact. The split catches up when the ads snapshot lands, seconds after a cancellation.
  - Sales-call GMV fills only once call-service publishes `call.booking_created.v1` (its lead desk is not built).
  - **Dashboard:** pulse row adds active farms (#23), active vendors (#15) and payment success today (#49).
  - **Role matrix test:** `admin-panel/src/features/metrics/__tests__/roles.test.ts`. It checks that Super Admin sees all 75; Support sees platform only; Ad Ops sees 68–71; Category never sees money or platform tiles; Finance sees 1 and 49 but not 61; and #51 shows only with `settlements.reverse`.
  - **Perf on volume** (5434, 200k orders over 13 months, 1M lines, 20k ad lines; committed + VACUUM, then removed; EXPLAIN ANALYZE p95 of 10–20 runs on a loaded laptop):

    | Query                                  | p95                                                                                  |
    | -------------------------------------- | ------------------------------------------------------------------------------------ |
    | GMV today                              | 3 ms                                                                                 |
    | marketplace, 92 days + previous        | 185 ms                                                                               |
    | growth, 13 months                      | 410 ms (base scan alone 320 ms)                                                      |
    | ad split, before the stored-GMV change | +400 ms                                                                              |
    | ad split, after                        | +35–60 ms                                                                            |
    | K9, 92 days                            | 90 ms median                                                                         |
    | active farms, 30 days                  | 26 ms                                                                                |
    | K4 pharma, 92 days                     | 1.3 s                                                                                |
    | liquidity sold variants, 30 days       | 515 ms (150 ms with a covering `order_lines (orderId) INCLUDE (…)` index, not added) |

  - **Open:** the cold reads above 200 ms come from P2/P3's live, exact design (no `order_daily_facts`). All are cached 60 s, or 1 h for past periods. The fix is a nightly rollup for closed days with today live, which is the plan's original design, plus the covering index. It is left for the owner to decide, because past days would then lag up to one night.

### D-74 · Warehouse Figma v2 (186 screens) → API alignment

- **Scope (user, 2026-12-08):** read every screen in `Documents/FarmX warehouse-1` + the v2 flow PDF and make every warehouse API match the Figma (change / remove / create), naming the service; dashboards may defer widgets without data. Plan approved after two review rounds; Phases 0–7 run back to back without stops (user).
- **CN at unload, GRN later (user):** the CN is custody (QC_HOLD / QUARANTINED, physical, not sellable); the GRN posts accounting. Unposted = `pendingGrnQty` (accepted, waiting for GRN) + `rejectedUnpostedQty` (damaged / held, until a disposal). Accounting = physical − unposted. Release before the GRN → 409 `GRN_PENDING`; only pending quantity is subtracted from releasable QC_HOLD.
- **Stock value (user):** qty × selling price, else MRP; `basis` on every value. `pricing.price_changed.v1` comes from product-service since D-83; variants without a price use MRP.
- **PO (user):** an approved PROCUREMENT restock request is the PO (`poNo`, prices, PDF, close). No separate PO entity.
- **Approvals (user):** admin-only, tiered matrix per subject (GLOBAL key per tier, maker ≠ checker); replaces `stock.adjustApprovalUnits` (no auto-apply).
- **Quality release (user):** `quality.hold_release` (G) or new W-scoped `quality.release_local` only after GRN, accepted inspection, not blocked, and `qualityState = RELEASED` or certificate VALID; else `NEEDS_GLOBAL_RELEASE`. GRN auto-releases only when `qualityState = RELEASED` (from `quality.batch_state_changed.v1`, highest version wins).
- **One truck, several POs:** one receiving per gate entry, one CN per PO (+ one for unplanned lines, last `finalForGate`), one GRN per CN.
- **Labels:** unit QR stays `WmsStockUnit`; PALLET / CARTON / CASE are parent labels; a split move marks parents BROKEN; parent scans need one bin + one status.
- **Floor:** one `WmsFloorTask` table (PA / RP / BT); `WmsUnitClaim` PK stops one unit on two tasks; bin capacity computed at read time (positions × unit dims + open allocations), never stored.
- **Counts:** freeze locks bins then positions before the snapshot; the engine checks the freeze after its own locks (423); adjustments apply the delta, never a set value.
- **Dashboards:** read models only (daily stats, movement daily with full SET recompute of today + yesterday — no watermark because uuid7 order ≠ commit order — stock summary, fulfilment daily, alerts); per-warehouse cache version + minute bucket ETag; Redis down → computed, no ETag.
- **Notifications:** warehouse-service mounts no stream; personal notices go `warehouse.user_notice.v1` → notification-service USER audience → existing SSE. Inbox gets kind / tags / ack / warehouse filter; recipients copy `warehouseId` at fan-out.
- **Deviations:** dock-to-stock starts at CN unload (`receivedAt`), not gate arrival; overview warehouse totals live in `meta.totals`; status-mix keeps `slices` beside the new `buckets`; product-KPI deltas Future (no daily SKU snapshot); the ASN step is not in the traceability chain (receiving has no ASN number); SOR return-due uses 90 days in SQL (= `SOR_RETURN_DAYS`); gate tabs map gate stages only. Migrations on the private test DB (5434) only.

### D-73 · Ads: ads-service (:3019) — booking, money, review, serving, reporting (Phases 1–6)

- **Scope (user, 2026-12-07, plan v3 after two review rounds, 20 points):** the guide PDF + §16
  FR-ADS-01…19 in one new service. Advertiser profile lives in ads-service (id = the auth VENDOR
  scope id); creatives are an uploaded image per size + live chips drawn by the app; all wiring in
  other services allowed; vendor portal wired later (op names match). Nothing cut for dates.
  Guide: `docs/ads/README.md`.
- **Money:** fares and GST parts in whole rupees (`Bᵣ = round(base × (reach/100)^0.8)`, then the
  season / fill / lead / last-minute multipliers clamped to 0.6–2.0 × Bᵣ); integer paise in the DB.
  Bonus is a discount before GST; tax invoice at capture (top-up = deposit). One refund calculator
  (cumulative allocation; every part back to its bucket; credit note whenever an invoiced value
  goes down). Manual money moves (CREDIT, MAKE_GOOD, WALLET_REFUND) are two-person requests.
  A refused card refund is closed in payment-service (state `CLOSED`) before wallet cash is paid.
- **Bookings:** one `TRANSITIONS` table under a row lock; seats are an all-or-nothing conditional
  update; holds 15 min (extended to the Razorpay expiry + 2 min); a late capture re-holds the same
  seats or refunds 100 %. Pauses are a set of causes; ADMIN / RECALL clear only by staff resume.
- **Review:** gate 1 authorise (4 working hours), gate 2 content (1 working day), Clinical Lead
  for disease claims (1 working day); three different people; working time Mon–Sat 09:30–18:30 IST
  minus holidays from the rate-card calendar.
- **Serving:** per-depot stock (`byNode`), 8 conditions, frequency cap 3 per farm / ad / day,
  HMAC serve tokens with `kid`; events ≤ 7 days late; attribution = last tap within 7 days, a
  sales-call lead within 30 days wins, reversed on cancellation. Settle at last day + 7 freezes
  results and raises under-delivery credits (platform-side minutes only, credited days skipped).
- **Reporting (Phase 5, 2026-12-08):** delivery from `ad_farm_reach_daily` (180 days) + farm-free
  `ad_delivery_cells` after that; outcomes from `ad_attributions` + `ad_leads`; cells under 25 farms
  hidden. XLSX writer in-house (`node:zlib`, no dependency), PDF via pdfkit; weekly (Mon 07:00 IST)
  and monthly (1st 07:00 IST) schedules send `ads.report_ready.v1` with a link (no file in mail).
  Admin insights: net revenue (less `ADJ-` credit notes), take rate (÷ marketplace GMV from
  `order.paid.v1`), fill (sold ÷ capacity × scopes × mandals × days), alerts written as actions,
  health funnel / speed / return codes / pause causes; cached 60 s. GST register CSV (BOM, CRLF,
  formula-injection guard, audited).
- **Hardening (Phase 6, 2026-12-08):** retention moves whole booking-days into cells in one
  statement (a half-finished run lost totals before; fixed). Campaign rollups skip the distinct-farm
  count. In-process p95 with volume (20k farm-days, 300 bookings): lists 6–42 ms, reports 5–125 ms,
  cold insights ≤ 74 ms. Concurrency tests: last seat, pay ∥ pay, pay ∥ hold expiry, verify ∥
  webhook, 5 pays → consecutive invoice numbers, two credits on one invoice, approve ∥ reject,
  cancel ∥ auto-release, 10 copies of one event. `scripts/load.ts` for the running stack.
- **Runtime:** `mem_limit 384m`, heap 256 MB, pool 5; delayed jobs + a 15-min sweeper (no
  per-minute polling).
- **Future (no source yet):** `call.booking_created.v1` (call-service booking confirm not built:
  leads arrive once it publishes); ad complaints and the organic tap rate (null); clearance
  objective (no clearance-offer source); vendor portal wiring. Migrations `20261231210500` …
  `20261231211310` are on the private test DB (5434) only — not Neon.

### D-71 · Membership tiers + Refer & Earn live in wallet-service; both OFF until M6

- **Scope (user, 2026-12-05, plan rev 2 after one review round):** Gold / Platinum tiers on 12
  months of delivered, paid, not-refunded spend, and Refer & Earn paid in reward points. Built
  M1–M5 in wallet-service (:3012); M6 (business inputs, backfill, switching on) needs a separate OK.
- **Why wallet-service:** the reward is a points lot (same ledger, hold, expiry and checks as
  D-54) and the spend facts come from the same `order.delivered.v1` / refund events. A second queue
  `wallet-service.loyalty` runs membership then referral handlers in one transaction, so the
  points earn queue and the loyalty queue never wait on each other.
- **Spend:** one fact row per delivered order + refund rows; `counted = net − max(0, Σrefunds −
refundedAtDelivery)` gives the same number whatever order the events arrive in. Window = 12 IST
  calendar months (month-end clamp); spend counts only after the points hold (`settlesAt`).
- **Tier rules:** upgrade at once on the window ending now (valid 12 months, end of day IST);
  renewal only at the anniversary on the window ending at the deadline; WAIT when held spend could
  still reach the threshold (no false GRACE); then GRACE (`graceDays`, ≥ the points hold, checked at
  publish) or DOWNGRADE. History keys from the account version, never a date.
- **Programmes:** versioned rows, one DRAFT, publish by someone who neither created nor edited
  it, PUBLISHED immutable (triggers), scheduled `effectiveFrom`; a tier code never disappears.
- **Referral safety:** one referral per referee ever (unique id + phone HMAC that survives account
  deletion, keys with ids for rotation); only new accounts with no orders, within the claim
  window; the qualifying order must be placed after the claim, inside the qualify window and above
  `referralMinOrderPaise` (switching on is refused at 0). The reward lot stays PENDING until that
  order settles, so a refund before then claws it back and nothing can be cashed first; after
  maturing it is the referrer's. Same device / GSTIN / PAN and the monthly cap → ON_HOLD for a
  person (approve re-checks the order).
- **Launch gates:** `membershipLaunched` / `referralEnabled` false → NOT_AVAILABLE / PROGRAM_OFF;
  benefits show COMING_SOON and no message names a benefit until its owner service builds it;
  tier changes before launch or from the backfill are `silent` (never notified).
- **Deviations from the plan text:** auth `/risk` returns device **hashes** (comparable across
  users) instead of device ids; the active-programme cache is an in-process memo bounded by
  min(15 s, next switch) instead of a Redis key bump; the backfill is idempotent by its single run
  row + 409 instead of an Idempotency-Key store; the seeded share text names no referee offer (no
  "₹500 off" before M6); events carry `changeKey` / `valuePaise` for notification dedupe and text.
- **Not on Neon:** migrations `20261231200000`–`20261231200400` are on the private test DB only.

### D-70 · Farmer in-app assistant ("FarmX Sahayak") in search-service — delivery 2 of D-66

- **Scope (user, 2026-12-05):** the customer app's chat / voice assistant on the user's own system
  prompt. Tools: `search_products`, `show_products`, `add_to_cart`, `my_orders`, `show_button`
  (CHECKOUT / VET_CALL / SUPPORT). Customers only; no staff assistant and no admin screens.
- **Policies — option A (user, round 2):** the FAQ / policy docs are under 30 pages, so they go
  into the cached system prompt as `<app_policies>` from one file,
  `src/features/assistant/app-policies.md` (written by the user; missing → "None yet." → every
  policy question gets SUPPORT). This replaces the D-66 plan of KB documents + RAG: no KB tables,
  no index, no `kb_search`, no KB admin. Upgrade path: A+ per-category files + `read_policy` tool
  → B DB-edited with maker ≠ checker → C full KB + RAG (Future in `docs/search.md`). 60 KB size
  guard test; each turn stores `policiesHash`.
- **Prompt edits to the user's text (3):** the `kb_search` rule → the `<app_policies>` rule; the
  `<data_rules>` first line now names `<app_policies>` as the only policy source; one `<style>`
  line: "Write your reply in the same message as show_products / show_button."
- **Model loop:** Messages API with a manual tool loop (not Managed Agents): tools call FarmX
  services with the user's token and must run on OpenAI too (`AI_PROVIDER`). Default
  `claude-opus-5-5`, `effort: low`, thinking left out (always on), prompt cache on the static
  system block, India date in a separate block after it. At most 5 model calls; one 40 s turn
  deadline, each call gets min(20 s, time left). Server-side refusal fallback only on Opus 5.5 /
  Sonnet 5.5 (Haiku 5.5 has none, so a model switch is env-only). Text + only show_* calls ends
  the turn without another model call (may not apply on Opus 5.5 when pre-tool text comes back
  as a progress block; the eval measures it). History replays neutral items of the last 6 turns,
  never thinking blocks.
- **Cart safety:** order-service cart add increments and has no idempotency key, so a PENDING
  intent is committed before the call, the lease is fenced first, and a retried turn that holds
  **any** intent is never re-run: it finishes with a fixed "cart check karein" + CHECKOUT.
  Missing one add beats adding twice. Guards in code: product / variant from this conversation's
  search results, no prescription items, min ≤ quantity ≤ max, one add per variant per turn.
- **Concurrency:** turn lease on the conversation (conditional UPDATE, 60 s, fenced finish);
  idempotency on `(userId, clientMessageId)` + request hash (DONE → replay, other body → 422,
  RUNNING → 409); DELETE while a turn runs → 409.
- **Limits and cost:** 10 / min and 50 / 24 h per user (`ASSISTANT_DAILY_LIMIT`),
  `ASSISTANT_ENABLED` kill switch, about $0.03–0.04 per message on Opus 5.5. Model choice is the
  user's (env only).
- **Privacy:** only masked text (phones, emails, UPI handles, long digit runs) and compact tool
  results reach the provider; no address / phone; logs never hold message text; turns purged after
  90 days; `user.deleted.v1` removes all chats. Assistant searches are not written to the user's
  search history or analytics.
- **Product-page rate limit:** the gateway forwards the client IP on `/v1/assistant`
  (`forwardPeer`), and search-service passes it as `x-forwarded-for` to product-service, so the
  public product-page limit stays per farmer.

### D-69 · Farms register from any Indian pin code (outside the delivery directory = not serviceable)

- Farm location (`PUT /farms/:id/location`) and backyard quick sign-up accept **any valid Indian pin**. A pin in `pin_codes` keeps its territory, district and nodes as before.
- A pin outside the directory: state from the first 3 digits (`geo/pin-states.ts`), territory = the state code (`MP`, `DL` …, created on first use, `districtName` = state name), no nodes, `serviceable: false`, district = the optional `district` field the app sends (else the state name). Farm IDs read `FX-MP-…`.
- `GET /farms/geo/pincodes/:pin` returns such pins with `serviceable: false` instead of 404; 404 only for a range India Post does not use. The app shows a notice, not an error.
- Deliveries still need a directory row: adding the pin later (`PUT /admin/farms/geo/pincodes/:pin`) under another territory (e.g. an AP pin under `WG`) makes an ACTIVE farm in the state territory hit `TERRITORY_LOCKED` on its next location change — support moves it.
- Requested by the app team 2026-12-07 (farmers outside the Godavari/Krishna launch belt could not register).

### D-68 · Monitoring: shared `/metrics`, Grafana stack, Super Admin System Monitoring

- **Metrics:** one `metricsPlugin` in `@farmx/common`, registered by `buildService()` for every
  service (`METRICS_ENABLED`, default on). `http_requests_total` + `http_request_duration_seconds`
  by route pattern (never ids) + default Node.js metrics. Services with their own metrics pass
  `metrics` (one registry). `/metrics` is never proxied; proxied requests (`X-Forwarded-For`) get
  Not Found. Scrape auth: `METRICS_TOKEN` (≥ 32 chars, optional; warning at start outside `local` when
  unset) → `Authorization: Bearer` only (SHA-256 + constant-time compare, 401). Prometheus gets the
  same env var, written to a file by its entrypoint for `credentials_file`.
- **Logs:** Fastify's own request lines are off (they carry raw URLs); request-timing writes one
  line per request (`request completed` / `slow request`) with route, method, statusCode, ms;
  requestId and service from the logger bindings. `LOG_PRETTY=false` gives JSON in the local Docker
  stack.
- **Stack:** `infra/docker/compose.monitoring.yml`, profile `monitoring` (off by default), included
  by the local stack and production compose. Prometheus, Loki (7 days), Grafana Alloy (Promtail is
  end-of-life), cAdvisor, redis / OpenSearch exporters, RabbitMQ built-in metrics. Docker access via a
  read-only socket proxy. Postgres exporter only in profile `monitoring-postgres` (Neon: scraping
  keeps compute awake; the readiness checks show the real DB). Grafana: own login, no anonymous,
  refuses to start without `GRAFANA_ADMIN_PASSWORD`.
- **Admin:** gateway `GET /v1/admin/system/overview` (Super Admin GLOBAL, checked by auth-service
  `/me` because the gateway holds no JWT key; 2 s timeout). Probes `/health/live` + `/health/ready`
  of every upstream in parallel, statuses only, cached 5 s with one in-flight build. Infra roll-up:
  all up / all down / mixed = degraded / unknown; RabbitMQ by TCP connect. Admin panel page
  "System Monitoring" (GLOBAL super_admin only) with auto refresh and an "Open Grafana" button
  (`VITE_GRAFANA_URL`); no embedding (no iframe, no framing headers). Top APIs: gateway
  `GET /v1/admin/system/top-apis` runs 4 fixed PromQL queries on `PROMETHEUS_URL` (slowest p95 /
  15 min, most 5xx / 1 h, per service; cached 15 s; `available: false` when Prometheus is off);
  Logs / Graphs deep links per service card and per Top APIs row. Graphs: gateway
  `GET /v1/admin/system/metrics?range=1h|6h|24h|7d` (Joi enum, 7 fixed PromQL queries, steps
  60 s / 5 min / 15 min / 2 h, end on a step boundary, cached 30 s per range, null = no data).
  Alert: blinking red banner + card ring on the page and a blinking dot on the sidebar item
  (GLOBAL super_admin; shared overview query every 30 s). Range is a Filters-panel filter.
- **Not done:** alert rules / notifications, Grafana embedding, Neon metrics.

### D-67 · logistics-service (:3018): driver app — Phases 1–9 (complete)

- **Plan:** rev 3 approved 2026-12-02 after two external reviews (51 points checked against the
  code). Build stops: STOP 2 after Phase 1 (this), STOP 3 before money (Phase 6: the CA confirms TDS
  per driver type; the RazorpayX account and low-balance alerts are ready). Everyone (EMPLOYEE /
  PARTNER / THREE_PL) is paid through RazorpayX, daily, after finance approval; paid km = trip km only.
- **Ownership:** warehouse-service keeps the fleet master (carriers, vehicles, drivers, trips),
  delivery state (OTP, POD, W3 exceptions), transfers, the packaging asset register and the
  temperature-class map. logistics-service owns the driver app's data: compliance documents, consent,
  later shifts, custody, readings, evidence, driver exceptions, earnings and TDS.
- **Driver login (auth):** `app` on `/auth/otp/send|verify` (`CUSTOMER` default, `DRIVER`).
  DRIVER signs in only an existing ACTIVE `LOGISTICS_PARTNER` (never creates one; 14 h session,
  `DRIVER_SESSION_HOURS`); CUSTOMER never signs in or creates an account on another type's phone.
  A mismatch either way = the same generic "invalid or expired code". Drivers need their own phone:
  `POST /internal/staff/logistics-partners` answers 409 `PHONE_IN_USE` for a farmer's number.
- **Warehouse fleet:** NEW `WmsDriver.appUserId` (unique; one driver per login, 409
  `APP_ACCOUNT_IN_USE`). The legacy `userId` staff link keeps its old meaning; every D-67 rule
  (eligibility, custody swap refusal, phone lock, suspend sync with auth) keys off `appUserId`, so
  legacy and 3PL-link drivers work as before. Also `driverType`, `defaultVehicleId`, eligibility
  flags, `WmsTrip.assignmentVersion`. Home-warehouse guard (`DRIVER_/VEHICLE_OTHER_WAREHOUSE`; no home
  = shared pool). Partial unique indexes: one PLANNED / LOADING / DEPARTED trip per driver and per
  vehicle (`assertFree` alone read without a lock). Moving / stopping a busy driver or vehicle → 409.
  A DEPARTED app-driver trip cannot swap driver or vehicle (409 `CUSTODY_TRANSFER_REQUIRED`).
- **Eligibility:** computed in logistics-service from VERIFIED, in-date documents and the
  `eligibility` setting (default: driver = licence + Aadhaar; cold = + cold-chain training; vehicle =
  insurance, permit, PUC, fitness; cold vehicle = refrigerated). A recompute holds the driver / vehicle
  row lock (`FOR UPDATE`). Warehouse stores the highest `version` only and checks it for app drivers.
- **Documents:** Aadhaar = last 4 digits only (the full number is refused; masked image); PAN and
  other numbers AES-256-GCM + keyed HMAC + mask (keyId 1, `LOGISTICS_PII_*`); one live driver per PAN;
  reviewer ≠ uploader (403 `SAME_PERSON`); the full number is shown only to a reviewer while
  UNDER_REVIEW; the old VERIFIED document stays valid until its replacement is approved; hourly
  expiry + "due soon" notices at 30 / 7 / 1 days (once per mark); expiry blocks only new trips.
- **Permissions:** `drivers.view` may now be held at a WAREHOUSE (scope GWO); new
  `drivers.documents_review` and `logistics.settings_manage` (run `pnpm db:seed`). **Deviation:** no
  DRIVER role / `drivers.app` key (the seed policy creates only super_admin): the driver guard is user
  type `LOGISTICS_PARTNER` + an ACTIVE, linked driver profile.
- **Other deviations:** documents carry the owner's `warehouseId` (review scope; it follows the
  owner on fleet events); audit `targetId` is VARCHAR(60) (it also holds setting keys).
- **Phase 2 (2026-12-03), shifts / trips / home:** checklist templates (built-in default; an
  ACTIVE template replaces it). Start Shift needs location, consent, eligibility, an odometer photo
  and the checklist. Cold-only problems open the shift `coldBlocked`, block the vehicle and raise
  READINESS_FAILED. One OPEN shift per driver and per vehicle (partial uniques). Auto-close every
  10 min: 14 h, or 36 h with a DEPARTED trip (LONG_SHIFT at 14 h). Trips: accept / decline
  (`logistics.trip_response.v1`; decline refused once custody is SUBMITTED / ACCEPTED), route,
  navigation, Back at depot. Warehouse completes a trip when every stop is resolved and the driver
  is within 300 m of the node or taps the button. Pings outside the shift are dropped. Warehouse
  attributes each point to its running trip: out-of-order points are stored, the last position
  only moves forward, and warehouse down → 503 with nothing acknowledged. Home, deliveries, scan
  and help contacts.
- **Phase 3, pickup custody / assets / cold chain:** warehouse `/wms/assets` (register,
  calibrations, transitions; `logistics.assets_manage`). Pack checks run in the same transaction:
  - the asset is available at this node and the logger calibration is in date;
  - box range = the intersection of the lines' temperature classes (422
    `INCOMPATIBLE_TEMPERATURE_CLASSES`);
  - HAZ never goes with CC_* or feed (422 `HAZ_SEGREGATION`);
  - cold boxes need assets when `requireColdAssets` is on.

  Custody stepper (scan, condition, issues, logger readings, submit) with `stopRef` NOT NULL and
  one live custody per (trip, kind, stopRef). Supervisor queue: confirm / reject (back to DRAFT) /
  resolve issue (`logistics.custody_ack`). `logistics.custody_changed.v1` ACCEPTED → warehouse
  marks the custody and issues the PACKED assets, once per custody (unique ISSUE movement). Stale
  events (driver / vehicle / assignmentVersion mismatch) are ignored. Reassign or cancel before
  departure resets custody, ISSUED → PACKED. An app-driver trip departs only with custody ACCEPTED
  (`CUSTODY_NOT_ACCEPTED`). Exceptions queue: one open per type + subject, acknowledge / resolve
  (`logistics.exceptions_manage`), `logistics.exception_raised.v1`.

- **Phase 4, delivery:** stop detail (hold banner, batches; receiver phone only while the stop is
  active), start, arrive (geofence informational). Verify-only OTP: resend after verify → 409
  `ALREADY_VERIFIED`. Handover steps:
  - seals (bad seal → SEAL_MISMATCH);
  - ≥ 2 photos, each with both hashes;
  - lines + Rx;
  - final cold check per logger (TEMP_EXCURSION).

  Confirm saga: visit CONFIRMING → warehouse deliver with `sourceRef` = visit id (unique
  `WmsPod.sourceRef`). A timeout → 202, then the `delivery-sync` job retries with backoff (after
  24 h → DELIVERY_SYNC_STUCK). A refusal → SYNC_REJECTED + DELIVERY_SYNC_REJECTED. Request help →
  AWAITING_OVERRIDE → OVERRIDE_PENDING + OTP_OVERRIDE_REQUESTED → LOG `override-deliver`
  (`logistics.delivery_override`, warehouse second-person approval). Cannot deliver: contact
  attempts, then fail, idempotent per attempt (409 `STALE_ATTEMPT`). Live board and evidence
  views. Handover time = capturedAt + device skew (`X-Device-Time`), bounded; out of bounds →
  SERVER time.

- **Phase 5, end of shift:** End Shift sheet: the shift's trips with delivered / rescheduled /
  still-syncing counts, stops without an outcome, assets issued vs returned, start odometer.
  Return scans: warehouse ISSUED → RETURNED under the asset row lock (`UNKNOWN_ASSET`,
  `NOT_ON_YOUR_TRIP`, 409 `ALREADY_RETURNED`). End shift:
  - 409 `OPEN_STOPS` only for stops with no outcome. CONFIRMING, FAILING, OVERRIDE_PENDING,
    SYNC_REJECTED and AWAITING_OVERRIDE count as done.
  - Odometer ≥ start, plus the photo. The shift row is locked.
  - The running trip gets `completionRequestedAt` in the same transaction. Warehouse completes it
    right away, or the `delivery-sync` job does once the last stop syncs. The mark clears on
    COMPLETED, CANCELLED or reassignment.
  - Unreturned shippers / loggers → ASSET_UNRETURNED per trip (never blocks).

  Warehouse `POST /wms/dispatch/trips/{id}/asset-returns/confirm` (`logistics.assets_manage`,
  reason) marks the still-ISSUED assets LOST and emits `dispatch.trip_assets_reconciled.v1`
  (deductions come in Phase 6).

- **Deviations (Phases 2–5):**
  - deliveries are read live from warehouse (internal driver routes + a 20 s manifest cache), with
    no `LgxDeliveryView` copy;
  - failure reasons and help contacts are settings (`delivery`, `contacts`), not tables;
  - an out-of-range pickup reading is stored as EXCURSION + TEMP_EXCURSION instead of a 422, so the
    evidence is kept;
  - the planned asset-id columns on custody / trips were dropped (`WmsAssetMovement` links them);
  - end of shift is its own feature (`closing`, avoids a shifts ↔ visits cycle);
  - no `logistics.trip_completion_requested.v1`: a direct warehouse call + job retry instead.
- **Permissions (Phases 3–5):** `logistics.custody_ack`, `logistics.assets_manage`,
  `logistics.exceptions_manage` (GLOBAL or WAREHOUSE); run `pnpm db:seed`.
- **Phase 6 (2026-12-03), earnings and payouts:**
  - payment-service `payouts` feature: RazorpayX adapter + mock (refused in prod), fund accounts
    (penny drop, name match with initials; only the last 4 digits stored), payouts keyed by the
    caller's `sourceRef` (provider idempotency key = payout id), signed `/webhooks/razorpayx`,
    forward-only status (QUEUED < PROCESSING < PROCESSED / FAILED < REVERSED), `payout-sync` job
    (send with backoff, refetch after 30 min, alert while QUEUED), events
    `payout.status_changed.v1` / `payout.fund_account_status_changed.v1`;
  - warehouse `GET /internal/wms/driver/trips/{id}/distance`: GPS km from the trip's stored points
    (accuracy ≤ 50 m, jumps > 120 km/h skipped, largest gap);
  - logistics rate cards (`logistics.fare_rate_manage`; EXCLUDE no-overlap per scope; most
    specific card wins), daily statements (DRAFT at shift end → hourly settle → finance → APPROVED
    → RazorpayX), TDS per driver type with catch-up and 194C(6) exemption, odometer cap, km review,
    carry-forward, asset-loss deductions (late ones go to the next statement), wallet APIs, bank
    accounts (48 h cooling + approval for changes, payouts held meanwhile, passbook ≤ 7 days), TDS
    CSV. Keys `logistics.statements_view` (GW), `logistics.statements_approve`,
    `logistics.bank_change_approve` (G).
- **Phase 7, transfer trucks:** `WmsTripType.TRANSFER`, `WmsTripTransfer`, transfer boxes
  (`WmsTransferPackage` + assets packed on a transfer), `POST /wms/dispatch/transfer-trips`, pickup
  issues the transfer boxes, the manifest's `drops` (one per destination), node-drop custody
  (kind DROP, `stopRef` = destination; destination supervisor confirms), receive guard
  (`DROP_CUSTODY_REQUIRED` for app-driver trips only), shippers / loggers MOVE to the destination
  on receipt (cleaning) and `POST /wms/assets/move` for empties, completion waits for every drop,
  statements pay `perTransferDropPaise` per confirmed drop.
- **Phase 8, notifications / support / weather:** notification rules + 16 templates (new trip,
  documents, custody, statements, bank incl. a mandatory security notice for changes, HIGH / CRITICAL
  exceptions to LOG or finance); `logistics.trip_assigned.v1`; events carry the driver's `userId`;
  support legal kind `PAYOUT_POLICY`; home weather from Open-Meteo (no key, cached per ~11 km
  cell, refreshed in the background); `docs/logistics/README.md`.
- **Phase 9, admin panel:** 13 logistics screens + 2 boards + settings object
  (`admin-panel/src/screens/defs/logistics.ts`), transfer trucks / asset returns / app access /
  transfer boxes on the warehouse screens; `check:api`: 968 admin operations, 0 unbound.
- **Deviations (Phases 6–9):** transfer boxes are their own table (`WmsTransferPackage`), not a
  nullable `WmsPackage.shipmentId`; the TDS exemption is a finance toggle with a reason (no
  `TDS_DECLARATION` document type yet); weather is cache-aside (no scheduled job); fund accounts are
  not deactivated after account deletion (they stay usable for unpaid statements; deactivation is
  Future); SUSPEND_PENDING suspension is not built (suspend applies at once, Phase 1).
- **Amendment 2026-12-04, manual payouts (user decision):** the driver only views earnings;
  finance keeps approval; the driver's home warehouse pays by hand and records it.
  - `earnings.payoutMode` MANUAL (default) | RAZORPAYX.
  - The account number / UPI id is stored AES-256-GCM encrypted (`payeeCipher`, PII keys) — an
    exception to "never store bank data". It is shown only to finance while checking the passbook
    and to `logistics.payout_release` holders, every view audited.
  - Finance approves VALIDATING accounts after the passbook check (a change only 48 h after the
    request).
  - `GET|POST …/statements/{id}/payee|mark-paid` (warehouse panel scoped + admin): releaser ≠
    approver ≠ adjuster, ACTIVE account only, once.
  - payment-service `PAYOUT_PROVIDER=off` (prod default) so it boots without RazorpayX.
  - Settings values are merged with their defaults, so keys added later (`payoutMode`) never read
    as undefined.
  - Also fixed: the `RAZORPAYX_ACCOUNT_NUMBER` pattern had lost its `\d`.
  - Migration `20261231180000_logistics_manual_payouts`.
- **Migrations (16):**
  - Phase 1: `20261231100000_logistics_foundation`, `…100100_index_trips_one_active_driver`,
    `…100200_index_trips_one_active_vehicle`, `…100300_index_drivers_app_user`;
  - Phases 2–5: `20261231110000_logistics_shifts`, `20261231120000_logistics_custody_assets`,
    `20261231130000_logistics_visits`, `…130100_index_pods_source_ref`,
    `20261231140000_logistics_shift_end`;
  - Phases 6–8: `20261231150000_payment_payouts`, `20261231150100_logistics_money`,
    `20261231160000_warehouse_transfer_trips`, `…160100_index_assets_current_transfer`,
    `…160200_index_transfers_trip`, `20261231170000_notification_logistics`,
    `20261231170100_support_payout_policy`;
  - indexes on existing tables are CONCURRENTLY, one per file.

  Docker / WSL is hung, so they were applied **only to a private throwaway Postgres 18
  (127.0.0.1:5434)** for the DB tests. They are not on local Docker 5433 and not on Neon.

### D-66 · search-service (:3017): unified search on OpenSearch, delivery 1 of 2

- **Scope (user, 2026-12-02):** delivery 1 = search over products, medicines, diseases,
  warehouses, inventory, orders and prescriptions (exact / keyword / semantic / hybrid), sync,
  suggest, history, admin indexes / reindex / tasks / analytics. Delivery 2 (separate plan) = verified
  KB documents (upload + maker ≠ checker, no URL fetching) + RAG assistant with citations for farmers
  and staff. Plan rev 4 after three external review rounds. Details: `docs/search.md`.
- **Stores:** OpenSearch 3.x self-hosted in local AND prod compose (user choice; `mem_limit 2g`,
  security plugin off, internal network only; prod needs host `vm.max_map_count=262144`). Search
  tables live in the shared `farmx` DB (`schema/search/*`). OpenSearch is derived data: rebuilt by
  reindex, no backup.
- **AI providers:** vectors always come from OpenAI (`text-embedding-3-small`, 512-d), whichever
  provider writes answers — the Claude API has no embeddings endpoint and the user declined Voyage.
  `AI_PROVIDER=openai|anthropic` (answers only) arrives with the assistant in delivery 2:
  `client.beta.messages.create` + server-side fallback beta, `text` blocks only, store `response.model`.
- **Sync = trigger + re-read:** events only queue `search_index_tasks`; the worker re-reads the owner's
  `/internal/…/search-docs` (one REPEATABLE READ, READ ONLY snapshot via `readSnapshot` in
  `@farmx/database`; `asOf` = owner DB clock in µs = OpenSearch external version for every write and
  delete). No version-column migrations in other services (`WmsStockSummary` has none).
- **Task rules:** a new event never steals a RUNNING row (only `generation` moves); claim also takes
  expired leases; attempts counted at claim (crash loops end FAILED after 8); one lease token per
  batch, heartbeat 30 s, every bulk / alias swap / finish fenced by the token; bulk 409 and delete 404
  = success; REINDEX has its own LIMIT-1 loop and answers 409 while PENDING / RUNNING.
- **Owner changes:** product-service emits `product.updated.v1` from `lockAndLoad` (every product
  write) and `product.disease_changed.v1` on disease writes; warehouse-service serves warehouses and
  stock on separate paths (separate features); vet-service reads the issuing vet's login through
  `vetsService.briefs` (near-static link, outside the snapshot).
- **Access:** the filter comes from the token only and sits inside both the BM25 query and the kNN
  pre-filter. Prescriptions follow vet-service's keys (`vets.view` all, `vets.consult` own), not
  `prescriptions.view`. New key `search.admin` (operations only).
- **Deviations from the plan text:** one parallel `_search` per type instead of `_msearch` (each
  request carries its own `search_pipeline`); the ACL is written into every sub-query instead of the
  hybrid-level `filter` (works on every OpenSearch version; the E2E leak test proves it); no
  autocannon script (latency measured in the E2E test against real OpenSearch); history items keep
  the search time (rows are batch-inserted). Migration `20261230100000_search_service` applied to the
  local DB (5433) only — not Neon.

### D-65 · Staff sessions last 12 hours; the refresh token always outlives the access token

- **Cause of the admin auto logout:** `super_admin` had a 15 min idle limit, exactly the access token lifetime. The panel refreshes after a 401, so the refresh token had always expired by then (`IDLE_TIMEOUT`).
- **Idle limit:** `super_admin` has no own limit any more (migration `20261228100000`); `ADMIN_SESSION_IDLE_MINUTES` is 720 (max 4320). `ADMIN_SESSION_MAX_HOURS=12` stays the hard cap, so staff sign in once per 12 hours. Vendor password sign-ins use the same setting. A role limit set in the panel still shortens it.
- **Idle clock:** for staff the limit is counted from the end of the access token (`idle + ACCESS_TOKEN_TTL_SECONDS`), because activity is only seen at a refresh. Customers are unchanged.
- **Lost answers:** only on `/auth/admin/session/refresh`, a token rotated at most 10 s ago rotates the live end of its chain (a page reloaded during its refresh is not a sign-out). Later reuse still revokes the family. `/auth/refresh` is unchanged.
- **Deviation:** FR-REG-20 asks for the shortest idle time for admins; the product owner chose no idle sign-out within 12 hours (2026-12-01).

### D-64 · Admin panel on the real APIs: cookie session, stats ranges, contract generator

- **Contract:** `../ADMIN_API_INTEGRATION.md` (generated by `admin-panel/scripts/contract` from routes, Joi schemas, guards and TypeScript types) is the single source of truth for the panel. Re-run `npm run gen:api` in `admin-panel/` after changing an admin route; `npm run check:api` fails when a screen and the contract disagree.
- **Cookie session** (auth-service, admin panel only): `POST /auth/admin/session`, `/mfa`, `/refresh`, `DELETE /auth/admin/session`. The refresh token is only in a cookie: `HttpOnly; Secure; SameSite=Strict`, name `__Secure-farmx_admin_rt`, path scoped to these routes (plain name without `Secure` only when APP_ENV=local). INTERNAL only. CSRF: header `X-FarmX-Admin: 1` and an `Origin` listed in `ADMIN_PANEL_ORIGIN` (the Host header is never used; unset = refuse everyone). A refused refresh never clears the cookie: a slower tab must not delete the cookie a faster tab just received. The token routes (`/auth/admin/login`, `/auth/refresh` …) are unchanged.
- **Trusted client IP:** on these routes the IP limit and the audit IP read X-Forwarded-For from the right, skipping `TRUSTED_PROXY_CIDRS`. The gateway appends the caller to X-Forwarded-For **only** for `/v1/auth/auth/admin/session*`; every other route forwards headers as before.
- **Stats APIs on growing tables** use `@farmx/common/stats`: `from` and `to` required, India days, at most 92 days apart. New indexes: one single-statement `CREATE INDEX CONCURRENTLY` migration per index, range column first, matching `@@index`.
- **Name lookups** (`…/lookup?ids=`): 1–100 ids, same `*.view` permission as the list.
- **Sales report:** `orders` and `gmv` leave out orders closed without a sale (REJECTED, CANCELLED, FAILED); `byStatus` counts all. Covering index `orders_placedAt_sales_idx` uses key columns (Prisma cannot express INCLUDE, and an unmatched index would show up as drift).
- **Routes shared by two panels** (quality-service `audience`): the new routes are registered for the admin audience only, so the warehouse panel is unchanged.
- **Vet stats and lists** follow the list scope: a WAREHOUSE grant counts the vets of that warehouse only. `/admin/vet/withdrawals` has no vet on its rows, so it needs a GLOBAL grant (like dispense exceptions).
- **Local second admin:** `SEED_APPROVER_EMAIL` / `_PASSWORD` in `db:seed`; refused unless APP_ENV=local and the database host is loopback.

**Open questions:** how OTPs are delivered (auth-service still sends them directly; moving them
to the notification service would need an internal send API and an SMS gateway), production Postgres hosting, and the Node 24 upgrade.
