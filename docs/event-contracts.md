# Event Contracts

_Last updated: 2026-11-11._ Events carry **facts** between services over RabbitMQ. Inside a service,
modules call each other's services directly; jobs inside a service use BullMQ.

**Status:** the contracts and the envelope are defined in code. The outbox relay, publisher,
consumers and inbox are not built yet (Phase 2), so **nothing is published today**.

| Code                                                                                                          | What                                                                    |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [`packages/infra/src/events/envelope.ts`](../packages/infra/src/events/envelope.ts)                           | `EventEnvelope<Type, Data>`, `EVENT_TYPE_PATTERN`                       |
| [`packages/infra/src/events/contracts/auth.events.ts`](../packages/infra/src/events/contracts/auth.events.ts) | auth-service contracts (`AUTH_EVENTS`, payload types, `AuthEventMap`)   |
| `services/*/prisma/schema/outbox.prisma`                                                                      | `outbox_events` (producer side) and `processed_events` (consumer inbox) |

## Envelope

```ts
interface EventEnvelope<TType, TData> {
  id: string; // UUID v7 = outbox row id = inbox de-dup key
  type: TType; // routing key, e.g. "user.registered.v1"
  version: number; // the N in .vN
  occurredAt: string; // ISO-8601, producer commit time
  source: string; // "auth-service"
  correlationId: string; // originating request id, carried through every hop
  causationId?: string; // event that caused this one
  data: TData;
}
```

## Delivery

```mermaid
sequenceDiagram
  autonumber
  participant S as Producer service
  participant DB as Producer DB
  participant X as RabbitMQ events (topic)
  participant Q as Consumer queue
  participant C as Consumer service
  S->>DB: BEGIN · business write · INSERT outbox_events · COMMIT
  loop outbox relay
    S->>DB: read unpublished rows
    S->>X: publish (confirm mode, routing key = type)
    S->>DB: set publishedAt
  end
  X->>Q: bind by routing key
  Q->>C: deliver (prefetch 20)
  C->>C: BEGIN · INSERT processed_events (id, consumer) · handle · COMMIT
  C-->>Q: ack after commit (duplicate id → skip + ack)
```

- **At-least-once.** The producer may publish an event twice, and the consumer inbox makes
  handling idempotent.
- **Failures.** Implemented today (`@farmx/infra/rabbitmq`): a failed delivery is re-queued with an
  `x-farmx-attempts` header, up to 5 attempts, then dead-lettered to `<queue>.dlq` (bound on
  `events.dlx`). A malformed envelope goes straight to the DLQ. Delayed retry queues (`.5s`, `.30s`,
  `.5m`) are a later refinement. The relay retries an outbox row up to 10 times (`attempts`, `lastError`).
- **Ordering** is not guaranteed across events. Consumers use `occurredAt` and the current state,
  never the arrival order.
- **Names.**
  - Exchange: `events` (topic). Retry exchange: `events.retry`. Dead-letter exchange: `events.dlx`.
  - Routing key: `<aggregate>.<event>.v<N>`.
  - Consumer queue: `<consumer-service>.<purpose>`, for example `notification.auth-events`.

## Rules

1. **The producer owns the contract.** It lives in `@farmx/infra/events/contracts/<producer>.events.ts`.
   Consumers import the types and never import producer code.
2. **Published contracts are never edited.** A breaking change becomes a new `.v(N+1)` type. Publish
   both versions until every consumer has moved, then retire the old one. Adding an optional field
   is the only non-breaking change.
3. **No secrets.** Never put passwords, hashes, OTP codes, tokens or keys in an event.
4. **Minimal personal data.** Include personal data only when a consumer needs it to act. Consumers
   must handle `user.deleted.v1` by deleting or anonymising their copy (DPDP).
5. **Facts, not commands.** Events are named in the past tense. To ask another service to do
   something, use internal HTTP.

## Catalog

### Published by auth-service

| Type                          | When                                                                                        | Payload (`data`)                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `user.registered.v1`          | A user account is created by any channel                                                    | `userId`, `userType`, `fullName`, `email \| null`, `phone \| null`, `preferredLanguage`, `registrationSource`, `parentUserId \| null` |
| `user.status_changed.v1`      | Activation, suspension, deactivation, lock, deletion request / cancel (`PENDING_DELETION`)  | `userId`, `previousStatus`, `status`, `changedByUserId \| null`                                                                       |
| `user.deleted.v1`             | Admin soft delete, or self-service purge after the grace period (D-55)                      | `userId`, `deletedByUserId \| null`                                                                                                   |
| `auth.session_compromised.v1` | Refresh-token reuse detected; the session family was revoked                                | `userId`, `familyId`, `revokedSessions`, `ip \| null`, `deviceId \| null`                                                             |
| `user.profile_updated.v1`     | Customer self-service: `PATCH /me` (name, email, photo) or a verified mobile change (D-58b) | `userId`, `userType`, `fullName`, `phone \| null`, `email \| null`, `changedFields[]` (current values, not a diff)                    |

`user.profile_updated.v1` consumer: farm-service queue `farm-service.events` (D-58b) syncs
`farm_owners.fullName` (never with a blank name) and `phone`, then drops the farm caches after commit.

Other consumers: none yet. The notification service will add welcome / account / security rules once they are (docs/notifications). Other expected consumers:
and services that keep a local read model of users.

### Published by farm-service

Contracts: [`contracts/farm.events.ts`](../packages/infra/src/events/contracts/farm.events.ts).
Rows are written to `outbox_events` in the same transaction (relay pending, Phase 2).

| Type                        | When                                   | Payload (`data`)                                                                                                                                                                                                                                                                                            |
| --------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `farm.submitted.v1`         | Registration submitted or resubmitted  | `farmId`, `ownerId`, `category`, `channel`                                                                                                                                                                                                                                                                  |
| `farm.activated.v1`         | Farm ID issued                         | `farmId`, `farmCode`, `ownerId`, `ownerUserId`, `category`, `productionTypes`, `territoryCode`, `pinCode`, `totalBirdCapacity`                                                                                                                                                                              |
| `farm.review_required.v1`   | Duplicate case opened                  | `farmId`, `caseId`, `signals`, `slaDueAt`                                                                                                                                                                                                                                                                   |
| `farm.needs_attention.v1`   | Changes requested from the owner       | `farmId`, `ownerUserId`, `issues[{docType, code}]`                                                                                                                                                                                                                                                          |
| `farm.status_changed.v1`    | Any status transition                  | `farmId`, `from`, `to`, `actorType`                                                                                                                                                                                                                                                                         |
| `farm.updated.v1`           | Capacity, address or admin correction  | `farmId`, `changedFields`                                                                                                                                                                                                                                                                                   |
| `farm.merged.v1`            | Duplicate merged into an existing farm | `farmId`, `intoFarmId`                                                                                                                                                                                                                                                                                      |
| `farm.owner_kyc_changed.v1` | Owner KYC status moved                 | `ownerId`, `ownerUserId`, `kycStatus`                                                                                                                                                                                                                                                                       |
| `farm.facts_changed.v1`     | After EVERY write to the farm row      | `FarmFactsV1`: `farmId`, `farmCode`, `ownerUserId`, `name`, `category`, `productionTypes`, `gstin`, `gstVerified`, `gstBusinessName`, `gstTradeName`, `invoiceName`, `gstVerifiedAt` (B2B / ITC billing), `stateCode` (GSTIN prefix, else territory state), `territoryCode`, `pinCode`, `status`, `version` |

`farm.facts_changed.v1` is a full snapshot (the farm row `version` after the write), so a read model never has to call farm-service back. Consumer: order-service.

**Content events** (feature `content`, D-50). No coordinates, farm ids or reader ids; readers are
resolved by the consumer through `GET /internal/farms/content/:id/audience?scope=segment|savers|both`
(keyset pages of user ids). Every payload carries `contentId`, `contentVersion`, `kind`, `severity`,
`title`, `placeLabel`.

| Event                  | When                                               | Extra payload                | Consumer audience                     |
| ---------------------- | -------------------------------------------------- | ---------------------------- | ------------------------------------- |
| `content.published.v1` | An item goes live with `notify` (ALERT default)    | `summary`                    | target segment                        |
| `content.corrected.v1` | An approved correction is applied with `notify`    | `correctionNote`             | segment + savers                      |
| `content.retracted.v1` | A live / ended item is withdrawn as wrong (always) | `retractNote`, `wasNotified` | savers (+ segment when `wasNotified`) |

Expected consumers: notification (pass, review and attention messages), loyalty, order, pricing
(tonnage tiers from capacity). The `user.deleted.v1` consumer in farm-service is pending (Phase 2).

### Published by catalog-service

| Type                          | When                                                           | Data                                                     |
| ----------------------------- | -------------------------------------------------------------- | -------------------------------------------------------- |
| `catalog.brand_updated.v1`    | Brand name, code, slug or active flag changed                  | `brandId`, `name`, `code`, `slug`, `isActive`, `version` |
| `catalog.brand_deleted.v1`    | Brand soft-deleted (after the product-service reference block) | `brandId`                                                |
| `catalog.category_deleted.v1` | Category soft-deleted (after the reference block)              | `categoryId`                                             |

Consumer: product-service, on queue `product-service.events`. It updates the brand name snapshot and the search text.

### Published by product-service

| Type                                            | When                                                                                    | Data                                                                                                                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `product.variant_created.v1`                    | Variant created (including with a new product)                                          | `VariantFactsV1`: ids, SKU, GTIN, names, manufacturer, pack, Rx, temperature class, shelf life, `categoryId`, `categoryPath` (root → self), `brandId`, `hsnCode`, `gstRate`, `weightGrams` (D-56), `minOrderQty`, `maxOrderQty`, `version` |
| `product.variant_updated.v1`                    | Variant or stock-relevant product fact changed                                          | `VariantFactsV1`                                                                                                                                                                                                                           |
| `product.variant_deactivated.v1`                | Variant deactivated or deleted, or product deleted                                      | `variantId`, `productId`, `version`                                                                                                                                                                                                        |
| `product.published.v1` / `product.suspended.v1` | Product became sellable / stopped being sellable                                        | `productId`, `variantIds`, `reason`                                                                                                                                                                                                        |
| `product.review_moderated.v1`                   | A review changed status by moderation (admin or auto-hide)                              | `reviewId`, `productId`, `userId`, `status`, `action` (approve / reject / hide / restore / auto_hide), `reason` → notification to the author (D-49)                                                                                        |
| `product.rating_changed.v1`                     | Published rating totals of a product changed                                            | `productId`, `ratingAvg` (decimal string or null), `ratingCount`, `sequence` (epoch ms) → search, wishlist cards                                                                                                                           |
| `product.updated.v1`                            | Any product write (fields, flags, status, media, links; emitted in `lockAndLoad`, D-66) | `productId` only → search-service re-reads the product                                                                                                                                                                                     |
| `product.disease_changed.v1`                    | A "Shop by Problem" disease was created, edited or deleted (D-66)                       | `diseaseId` only → search-service re-reads the disease                                                                                                                                                                                     |

Consumers: inventory-service (inventory items), logistics master sync (FR-PRD-001), order-service (variant read model). A product category or brand change re-emits `variant_updated` for every variant with the same variant `version`, so consumers order snapshots by (`version`, `occurredAt`).

### Published by inventory-service (built 2026-11-21, D-33 / D-36)

| Type                                 | When                                                                                                                              | Data                                                                                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inventory.availability_changed.v1`  | Network sellable quantity of a variant changed (publisher job, 2 s; deduplicated: only on a real change, incl. a per-node change) | `variantId`, `availableQty`, `inStock`, `lowStock`, `byNode?` (`[{ nodeId, availableQty, inStock }]`, full allocatable set, D-52), `sequence` (per variant) |
| `inventory.low_stock.v1`             | A warehouse × variant **crossed down** to its reorder level (once per dip)                                                        | `variantId`, `warehouseId`, `availableQty`, `threshold`                                                                                                     |
| `inventory.reservation_committed.v1` | `order.paid` accepted (re-sent on a duplicate)                                                                                    | `reservationId`, `orderRef`, `recovered`, `lines[{warehouseId, variantId, qty}]` (D-56: what is held per warehouse)                                         |
| `inventory.reservation_rejected.v1`  | Late payment after expiry and the stock is gone (or nothing is held)                                                              | `reservationId`, `orderRef`, `shortfall[]`                                                                                                                  |
| `inventory.reservation_released.v1`  | Stock given back (reject / cancel / fail / admin / orphan sweep)                                                                  | `reservationId`, `orderRef`, `scope` FULL·PARTIAL, `lines[{warehouseId, variantId, qty}]` (per warehouse since D-56)                                        |
| `inventory.reservation_expired.v1`   | An ACTIVE (unpaid) hold passed its window                                                                                         | `reservationId`, `orderRef`                                                                                                                                 |

### Published by payment-service (built 2026-11-22, D-37 / D-45)

Contracts: `packages/infra/src/events/contracts/payment.events.ts`. Money is integer **paise**; only masked instrument data.

| Type                          | When                                                                           | Data                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `payment.captured.v1`         | Money captured (once per payment; also for a closed order → order refunds, R5) | `paymentId`, `orderId`, `orderNo`, `amountPaise`, `expectedPaise`, `currency`, `method`, `providerPaymentId` |
| `payment.failed.v1`           | An attempt failed (retry allowed until expiry)                                 | `paymentId`, `orderId`, `errorCode`, `errorReason`                                                           |
| `payment.expired.v1`          | Not paid before `expiresAt` (after a live gateway check)                       | `paymentId`, `orderId`                                                                                       |
| `payment.refund_initiated.v1` | Gateway accepted the refund                                                    | `refundId`, `sourceRef`, `paymentId`, `orderId`, `amountPaise`, `providerRefundId`, `expectedBy`             |
| `payment.refund_processed.v1` | Refund completed (re-sent if the same `sourceRef` is requested again)          | … + `arn`, `refundedPaise`, `capturedPaise`                                                                  |
| `payment.refund_failed.v1`    | Retries exhausted / refused (EXCEEDS_CAPTURED, PAYMENT_NOT_CAPTURED …)         | `refundId`, `sourceRef`, `paymentId`, `orderId`, `amountPaise`, `reason`                                     |

Built in W2 (2026-11-21, D-54) — wallet top-ups only (purpose WALLET_TOPUP; never sent as the order events above):

| Type                        | When                                                              | Data                                                                                                                                                                                           |
| --------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment.topup_captured.v1` | Money for a top-up captured (once per payment, also after expiry) | `paymentId`, `paymentNo`, `topupId`, `userId`, `amountPaise` (captured), `expectedPaise`, `currency`, `method`, masked `bank` / `cardLast4` / `cardNetwork` / `vpaMasked`, `providerPaymentId` |
| `payment.topup_failed.v1`   | A top-up attempt failed (retry allowed)                           | `paymentId`, `topupId`, `userId`, `errorCode`, `errorReason`                                                                                                                                   |
| `payment.topup_expired.v1`  | Not paid in time (after a live check)                             | `paymentId`, `topupId`, `userId`                                                                                                                                                               |

Wallet checkout (W3, D-54): a WALLET payment (order paid in full from the wallet) publishes the same `payment.captured.v1` / `payment.failed.v1` / `payment.expired.v1` with `method: "wallet"` (failure `errorCode` `INSUFFICIENT_WALLET_BALANCE` / `WALLET_FROZEN`); its refunds publish `payment.refund_*` with `arn` = wallet journal number.

Built 2026-11-28 (D-63 phase 3) — vet-service fees (purpose `VET_SERVICE`, `referenceType` CONSULTATION | LAB_BOOKING; never sent as the order or top-up events). Consumer: vet-service.

| Type                              | When                                                                   | Data                                                                                                                                          |
| --------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `payment.vet_service_captured.v1` | Fee captured (once per payment, also after the consult timed out)      | `paymentId`, `paymentNo`, `referenceType`, `referenceId`, `userId`, `amountPaise`, `expectedPaise`, `currency`, `method`, `providerPaymentId` |
| `payment.vet_service_failed.v1`   | An attempt failed (`final: false`) or not paid in time (`final: true`) | `paymentId`, `referenceType`, `referenceId`, `userId`, `final`, `errorCode`, `errorReason`                                                    |
| `payment.vet_service_refunded.v1` | Outcome of a `vet.refund_requested.v1` (PROCESSED, or FAILED for good) | `refundId`, `sourceRef`, `paymentId`, `referenceType`, `referenceId`, `amountPaise`, `status`, `arn`, `reason`                                |

### Consumed by payment-service

Queue `payment-service.events`: `order.refund_requested.v1` → refund (unique `sourceRef`; FAILED_FINAL + same sourceRef = retry); `order.rejected.v1` / `order.cancelled.v1` / `order.failed.v1` (scope FULL) → void the open payment.

### Consumed by inventory-service

Queue `inventory-service.events`: `product.variant_created.v1` / `variant_updated.v1` / `variant_deactivated.v1` → `inventory_variant_projections` (version-guarded, incl. temperature class for cold-chain allocation); `order.paid.v1` → commit (or recovery / reject); `order.rejected.v1` / `order.cancelled.v1` / `order.failed.v1` → release (FULL or PARTIAL lines). Order contracts live in `packages/infra/src/events/contracts/order.events.ts` ahead of their producer (OMS P3).

### Consumed by product-service

| Type                                | Producer                                             | Data                                                                                                                                                            |
| ----------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inventory.availability_changed.v1` | inventory-service                                    | `variantId`, `availableQty`, `inStock`, `lowStock`, `sequence`                                                                                                  |
| `pricing.price_changed.v1`          | product-service (D-83)                               | `variantId`, `sellingPrice`, `currency`, `effectiveFrom`, `sequence`                                                                                            |
| `order.delivered.v1`                | F1 shipments (future; contract in `order.events.ts`) | `orderId`, `orderNo`, `userId`, `deliveredAt`, `lines[{ lineNo, variantId, productId, qty }]`, `netPaidPaise` (D-54: reward points) → review eligibility (D-49) |

A projection applies an event only if its `sequence` is newer than the stored one.

### Published by order-service (orders, built 2026-11-23, D-34…D-45)

Contracts: `packages/infra/src/events/contracts/order.events.ts`. Ids only, never PII.

| Type                        | When                                                                                                                                   | Data                                                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `order.placed.v1`           | Order created (PENDING_ADMIN_CONFIRMATION, unpaid)                                                                                     | `orderId`, `orderNo`, `userId`, `farmId`, `grandTotal`, `paymentDueAt`, `shipTo {name, district, pinCode}` (D-56; no phone or street) |
| `order.paid.v1`             | Payment captured for an open order → inventory commits                                                                                 | `orderId`, `orderNo`, `reservationId` (null = look up by order), `paymentId`, `amount`                                                |
| `order.failed.v1`           | System closed it (unpaid / no stock / late payment, stock gone); also re-sent as ORDER_CLOSED when a commit arrives for a closed order | `orderId`, `orderNo`, `reservationId`, `scope` FULL, `lines`, `reasonCode`                                                            |
| `order.refund_requested.v1` | Refund decision (late payment R5, stock rejected R4, failed after payment)                                                             | `sourceRef`, `orderId`, `paymentId`, `amountPaise`, `reason`, `isSystem`, `requestedBy`                                               |

Built in P4 (2026-11-24):

| Type                      | When                                                                     | Data                                                                                          |
| ------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `order.confirmed.v1`      | Admin confirmed (paid + committed) → future shipments / invoice          | `orderId`, `orderNo`, `reservationId`, `confirmedAt`, active `lines` (lineNo, variantId, qty) |
| `order.rejected.v1`       | Admin rejected, or auto-rejected (REVIEW_TIMEOUT)                        | release shape: `scope` FULL, `reasonCode`                                                     |
| `order.cancelled.v1`      | Buyer / staff cancelled — whole (FULL) or some items (PARTIAL + `lines`) | release shape                                                                                 |
| `order.review_overdue.v1` | A paid order waited longer than the review SLA (once per order)          | `orderId`, `orderNo`, `waitingMinutes`                                                        |

`recovery-watch` re-sends a release (`order.rejected/cancelled/failed`) or `order.refund_requested` that did not land (same keys; consumers are idempotent).

### Consumed by order-service

Queue `order-service.events`: `product.variant_created.v1`, `product.variant_updated.v1`, `product.variant_deactivated.v1`, `pricing.price_changed.v1`, `inventory.availability_changed.v1` (cart soft stock check, `sequence`-guarded), `farm.facts_changed.v1` → `order_variant_projections` and `order_farm_projections`. Facts land only when (`version`, `occurredAt`) is newer than the stored pair; prices only when `sequence` is newer. Variant facts without `categoryId` / `brandId` (an older producer) are ignored.

Queue `order-service.events` now also binds `payment.captured/failed/expired/refund_initiated/refund_processed/refund_failed.v1` and `inventory.reservation_committed/rejected/released.v1` → order lifecycle (row lock + status guards; duplicates and stale events are no-ops). `payment.captured.v1` and `payment.refund_processed.v1` also write the order money ledger first (D-47, idempotent per payment / refund).

D-76 metrics bindings: `support.ticket_created.v1` (K9 `order_support_links`, first ticket wins), `vet.consultation_status_changed.v1` (#64 blocked-Rx routing) and `ads.attribution_changed.v1` (#2 `order_ad_lines`: the snapshot replaces the order's rows under an advisory lock unless a newer one is stored).

### Planned: order management + payments (D-34…D-45, not built yet)

The full list is in [`oms/06-events.md`](oms/06-events.md). It covers:

- `order.placed`, `order.paid`, `order.confirmed`, `order.rejected`, `order.cancelled`, `order.failed`, `order.refund_requested`, `order.review_overdue`
- `payment.captured`, `payment.failed`, `payment.expired`, `payment.refund_initiated`, `payment.refund_processed`, `payment.refund_failed`
- `inventory.reservation_committed`, `inventory.reservation_rejected`, `inventory.reservation_released`

All are `.v1`. Logistics and WMS will consume `order.confirmed.v1` (not `order.paid`, unlike Logistics PRD §8.5). A delivery OTP never travels in an event.

### Published by wallet-service (W1 built 2026-11-20, D-54)

Contracts: `packages/infra/src/events/contracts/wallet.events.ts`. Ids and amounts only.

| Type                           | When                                                                                                     | Data                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `wallet.transaction_posted.v1` | A journal moved a customer wallet (once per journal, same transaction)                                   | `journalId`, `journalNo`, `userId`, `kind`, `category`, `direction`, `amountPaise`, `balanceAfterPaise`, `refType`, `refId`   |
| `points.transaction_posted.v1` | A points journal changed a customer's points (W4)                                                        | `journalId`, `journalNo`, `userId`, `kind`, `deltaPts`, `availableAfter`, `pendingAfter`, `refType`, `refId`                  |
| `points.expiring_soon.v1`      | A lot's points expire within the notice window (once per lot)                                            | `userId`, `points`, `expiresAt`                                                                                               |
| `membership.tier_changed.v1`   | D-71: a tier history row was written (JOINED · UPGRADED · RENEWED · GRACE_STARTED · DOWNGRADED · CLOSED) | `userId`, `kind`, `fromTier`, `toTier`, `validUntil`, `silent` (backfill / before launch: never notify), `changeKey` (dedupe) |
| `membership.lapse_warning.v1`  | D-71: tier deadline close and spend short (7-day NOTICE once per deadline, or the customer's REMINDER)   | `userId`, `tierCode`, `expiresOn` (IST day), `retainShortfallPaise`, `reason`                                                 |
| `referral.status_changed.v1`   | D-71: a referral moved (ATTACHED · ON_HOLD · REWARDED · REVERSED · EXPIRED · REJECTED · CANCELLED)       | `referralId`, `referrerUserId`, `refereeUserId`, `from`, `to`, `points`, `valuePaise`, `matureAt`                             |

### Consumed by wallet-service

Queue `wallet-service.events`: `order.delivered.v1` → reward points (PENDING, needs `netPaidPaise`), `payment.refund_processed.v1` → pro-rata points reversal (once per refund), `payment.topup_captured.v1` → credit the top-up once (ledger key `topup:<id>`), `payment.topup_failed.v1` → FAILED (retry allowed), `payment.topup_expired.v1` → EXPIRED (a later capture still completes it).

Queue `wallet-service.loyalty` (D-71, one transaction per event: membership step, then referral step): `order.delivered.v1` → spend fact (needs `netPaidPaise`; `placedAt` / `refundedPaise` used when present) + referral qualify, `payment.refund_processed.v1` → refund fact + referral hold reject / PENDING reward clawback, `order.rejected.v1` / `order.cancelled.v1` / `order.failed.v1` with `scope` FULL → the order's counted member delivery is given back (D-80 P6), `user.deleted.v1` → membership CLOSED (silent), open referrals CANCELLED, code disabled.

### Consumed by warehouse-service (built 2026-11-23, D-56 P3)

Queue `warehouse-service.events` → the order read model of each warehouse (W2.03 Active Orders,
the `HAS_OPEN_ORDERS` deactivation guard):

- `order.placed.v1` → order header (order no, ship-to name, district, PIN).
- `inventory.reservation_committed.v1` → one NEW row per warehouse in `lines` (first commit wins).
- `order.confirmed.v1` → ALLOCATED. Safe ordering: an order can be confirmed only once its stock is
  COMMITTED, which order-service learns from `reservation_committed`.
- `order.delivered.v1` → DELIVERED.
- `order.rejected.v1` / `order.cancelled.v1` / `order.failed.v1` with scope FULL, and
  `inventory.reservation_released.v1` FULL → CANCELLED.
- `inventory.reservation_released.v1` PARTIAL → units reduced per warehouse line; none left → CANCELLED.

Status only moves forward; terminal rows never change.

### Consumed by notification-service (built 2026-11-19, D-46)

Queue `notification-service.events` (consume-only; publishes nothing): `order.placed.v1` (also
records order → buyer in `notification_order_projections`), `order.confirmed.v1`,
`order.rejected.v1`, `order.failed.v1` (`ORDER_CLOSED` re-sends notify nobody),
`order.cancelled.v1`, `order.review_overdue.v1`, `payment.captured.v1`, `payment.failed.v1`,
`payment.refund_initiated.v1`, `payment.refund_processed.v1`, `payment.refund_failed.v1`,
`inventory.low_stock.v1`, the five `support.*.v1` events (D-55), the eight farmer / vet `vet.*.v1` events (D-63) and the three D-71 wallet events (`membership.tier_changed.v1`, `membership.lapse_warning.v1`, `referral.status_changed.v1`: REWARDED / REVERSED only). Business dedupe keys absorb recovery re-sends; buyer events need the
order projection (an event before its `order.placed` is retried, then dead-lettered). Rules,
audiences and channels: [`notifications/README.md`](notifications/README.md#consumed-events).

### Published by support-service (built 2026-11-23, D-55)

Ids, codes and states only — never message text or phone numbers. Outbox → `events` exchange.

| Type                               | When                                                                 | Payload (`data`)                                                                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `support.ticket_created.v1`        | A ticket is raised (app or agent intake)                             | `ticketId`, `ticketNo`, `app`, `requesterId`, `topicCode`, `priority`, `team`, `channel`, `resolveDueAt`, `orderId`? (D-76; consumer: order-service K9 links) |
| `support.ticket_replied.v1`        | An agent posted a PUBLIC message (never internal notes)              | ticket ref + `messageId`, `seq`, `agentId`                                                                                                                    |
| `support.ticket_status_changed.v1` | Any status transition (incl. auto-close)                             | ticket ref + `from`, `to`, `actorId                                                                                                                           | null`            |
| `support.ticket_escalated.v1`      | Escalation to another team / agent                                   | ticket ref + `team`, `level`, `assigneeId                                                                                                                     | null`, `actorId` |
| `support.sla_breached.v1`          | First-response or resolve deadline passed (once per ticket and kind) | ticket ref + `kind`, `priority`, `team`, `assigneeId                                                                                                          | null`, `dueAt`   |

Ticket ref = `ticketId`, `ticketNo`, `app`, `requesterId`. Consumer: notification-service
(requester push for replies / resolution / escalation; desk alerts for URGENT / HIGH tickets and
SLA breaches).

| Type                                    | When                                                                  | Payload (`data`)                                                               |
| --------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `support.application_status_changed.v1` | Staff approved / rejected a dealer / partner application (2026-11-24) | `applicationId`, `applicationType`, `applicantUserId`, `from`, `to`, `actorId` |

No business name or review notes in the payload. Consumer: notification-service (push to the
applicant, templates `support.application_approved` / `support.application_rejected`).

### Consumed by support-service

Queue `support-service.events`: `user.deleted.v1` → delete the requester's private files, scrub
their text / phone / name, close their open tickets (agent loads released), close their sockets;
`user.status_changed.v1` (not ACTIVE) → close the user's live-chat sockets on every replica.

### Published by warehouse-service (built 2026-11-23, D-56 P1)

Contracts: `packages/infra/src/events/contracts/warehouse.events.ts`. Full snapshots, applied only
when newer than what the consumer holds (duplicates and out-of-order deliveries are harmless).

| Type                             | When                                               | Data                                                                                                                                                                                                                                                               |
| -------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `warehouse.upserted.v1`          | Warehouse created, edited, status changed, deleted | `warehouseId`, `version`, code, name, type (MOTHER/DEPOT), status (SETUP/ACTIVE/LIMITED/INACTIVE), parent, address, district, state, PIN, lat/long, `temperatureClasses`, `isAllocatable`, `priority`, D-80 `servesAllPins`, `allPinsPriority`, `gstin`, `deleted` |
| `warehouse.coverage_replaced.v1` | Service areas / PINs changed                       | `warehouseId`, `coverageVersion`, `entries[{pinCode, priority}]` (the complete set, ≤ 5,000)                                                                                                                                                                       |

Consumers: inventory-service → `inventory_warehouses` / `inventory_warehouse_coverage` projection
(same ids; allocation unchanged; D-80: `servesAllPins` warehouses also serve every other PIN at
`allPinsPriority`). D-80: logistics-service → `logistics_warehouses` / `logistics_warehouse_coverage`
(delivery lanes); order-service → `order_warehouses` (upserted only: the delivery-fee warehouse).

### Published by warehouse-service (built 2026-11-24, D-57)

Contracts: `packages/infra/src/events/contracts/warehouse.events.ts` (+ `inventory.events.ts`,
`order.events.ts` for the two events other services publish for D-57).

| Event                                 | When                                                     | Data (key fields)                                                                                                                                                                                                              | Consumers                                                               |
| ------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `warehouse.stock_changed.v1`          | Any physical stock change in WMS                         | `movementId`, `warehouseId`, `kind`, `lines[{variantId, sellableDelta, damagedDelta}]` (idempotent by movementId)                                                                                                              | inventory                                                               |
| `warehouse.thresholds_changed.v1`     | Safety / reorder / target edited (WMS owns them)         | `warehouseId`, `variantId`, `safetyStock`, `reorderLevel`, `targetStock`, `version`                                                                                                                                            | inventory (projection)                                                  |
| `warehouse.stock_cutover.v1`          | Cutover step (freeze / activate / rollback)              | mode, step, by                                                                                                                                                                                                                 | inventory, ops                                                          |
| `warehouse.job_failed.v1`             | A job failed or its heartbeat is stale                   | `job`, `error`, `at`                                                                                                                                                                                                           | notification (ops admins)                                               |
| `shipment.status_changed.v1`          | Every shipment transition                                | `shipmentId`, `shipmentNo`, `orderId`, `orderNo`, `warehouseId`, `from`, `to`, `at`, `orderShipments` snapshot (each entry has the shipment `version`; consumers keep the highest per shipment, D-57 2026-11-24). Never an OTP | order (F1 status), notification, vendor (payable due at delivery, D-84) |
| `shipment.dispatched.v1`              | Gate-out (PACKED / READY → DISPATCHED)                   | `dispatchId` (dedupe key), `shipmentId`, `orderId`, `warehouseId`, `lines[{variantId, qty}]`                                                                                                                                   | inventory (issue once)                                                  |
| `shipment.split_planned.v1`           | A split / backorder plan executed with a notice          | `orderId`, `orderNo`, `legs[{warehouseId, qty, plannedAt}]`, `backorders[{variantId, qty, promiseDate}]`                                                                                                                       | notification (buyer notice)                                             |
| `warehouse.routing_rules_replaced.v1` | Any routing rule / fallback / throttle change; cap watch | Full snapshot: `version` (consumer keeps the highest), live `rules[]`, `fallback` (+ `maxDistanceKm`), `throttles[{warehouseId, paused, maxOrdersPerDay, capReached}]`                                                         | inventory (checkout)                                                    |

Also new for D-57: `inventory.issue_rejected.v1` (inventory → WMS: over-issue at dispatch →
ISSUE_MISMATCH exception) and `order.delivery_updated.v1` (order → WMS: `orderId`, `orderNo`,
`changes[]`, `pinCode`, `district`, `deliveryPromise`; no PII — WMS pulls the facts again and raises
ALLOCATION_ISSUE when the assigned node no longer serves the PIN).

warehouse-service consumes (queue `warehouse-service.events`): `order.placed|paid|confirmed|delivered|rejected|cancelled|failed|delivery_updated.v1`,
`inventory.reservation_committed|reservation_released|issue_rejected|availability_changed.v1`
(the last feeds the W3.13 storefront sync, newest `sequence` wins), `product.variant_created|updated|deactivated.v1`.

### Published by warehouse-service (built 2026-11-25, D-62 gate)

| Event                          | When                                                                            | Data (key fields)                                                                                                                                                                                                                                                                                                     | Consumers                               |
| ------------------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `gate_entry.status_changed.v1` | Every gate entry status change (gate-in … exit, block, hold, turn-away, cancel) | `gateEntryId`, `entryNo`, `shipmentId`, `shipmentNo`, `warehouseId`, `vendorId`, `restockRequestId`, `vehicleRegNo`, `status`, `previousStatus`, `outcome` (COMPLETED / REJECTED), `netKg`, `varianceKg`, `debitNoteRequired`, `noReceipt`, `at`. **No driver PII.** Correlation id `gate:<entry>:<status>:<version>` | Future: W6 receiving, analytics, alerts |

### Published by warehouse-service (built 2026-12-09, D-74)

| Event                       | When                                                          | Data (key fields)                                                                                                    | Consumers                                                                              |
| --------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `warehouse.grn_posted.v1`   | GRNs posted for a receiving (one per CN / PO)                 | `receivingId`, `rcvNo`, `warehouseId`, `vendorId`, `grns[{grnNo, cnNo, receiptId, poNo, acceptedUnits}]`, `postedAt` | Future: finance / AP                                                                   |
| `warehouse.alert_raised.v1` | A new W1 alert opens                                          | `alertId`, `warehouseId`, `type`, `severity`, `title`, `detail`, `deepLink`, `raisedAt`                              | notification-service (HIGH / CRITICAL → `inventory.view` at the warehouse, kind ALERT) |
| `warehouse.bins_frozen.v1`  | A cycle count freezes bins                                    | `countId`, `countNo`, `warehouseId`, `binCodes`, `frozenBy`, `frozenAt`                                              | notification-service (`inventory.view` at the warehouse)                               |
| `warehouse.user_notice.v1`  | Override decided, count assigned, task assigned (to one user) | `userId`, `warehouseId`, `kind`, `refNo`, `title`, `body`, `deepLink`. No PII.                                       | notification-service (USER audience → SSE on the handheld)                             |

Consumed by warehouse-service (D-74): `pricing.price_changed.v1` (from product-service, D-83; no price = MRP), `product.variant_*` (adds `mrp`, `lengthMm`, `widthMm`, `heightMm`), `quality.batch_state_changed.v1` (now also stores `state` + `version`).

### Published by quality-service (built 2026-11-25, D-60)

Contracts: `packages/infra/src/events/contracts/quality.events.ts`. Ids, codes and verdicts only.

| Event                                 | When                                           | Data (key fields)                                                                                                                                             | Consumer     |
| ------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `quality.spec_changed.v1`             | A SKU specification is saved (W16.09)          | `variantId`, `holdOnReceipt`, `releaseMode`, `isActive`, `version` (keep the highest)                                                                         | warehouse    |
| `quality.decision_requested.v1`       | RELEASE / QUARANTINE / RECALL decided (W16.07) | `decisionId`, `decisionNo`, `batchId`, `kind`, `stateVersion` (orders decisions), `actorUserId`, `reason`                                                     | warehouse    |
| `quality.decision_retry_requested.v1` | QA retries the failed warehouses of a decision | `decisionId`, `batchId`, `warehouseIds`, `actorUserId`                                                                                                        | warehouse    |
| `quality.batch_state_changed.v1`      | Decision, COA review or COA expiry             | `batchId`, `state`, `qualityBlocked`, `certificateStatus`, `coaRef`, `version`, `certSeq` (D-76, additive: highest wins for the certificate copy)             | warehouse    |
| `quality.coa_published.v1`            | Independent COA approved                       | `coaId`, `coaNo`, `batchId`, `batchNo`, `productName`, `verdict`, `cnNos`, `watcherUserIds`                                                                   | notification |
| `quality.batch_recalled.v1`           | Recall (failed independent COA or QA recall)   | `decisionId`, `batchId`, `batchNo`, `productName`, `cnNos`, `buyers[{userId, orderId, orderNo}]` (later buyers get their own event, once per decision × user) | notification |

New warehouse-service events for D-60 (`warehouse.events.ts`): `warehouse.receipt_created.v1` (CN + batch lines with variant facts and initial status, written in the receipt transaction), `warehouse.shipment_batches.v1` (gate-out: `customerUserId`, `orderNo`, `lines[{variantId, batchId, qty}]`), `warehouse.quality_tasks_planned.v1` (`decisionId`, `warehouseIds`), `warehouse.quality_task_updated.v1` (`status` DONE / NO_STOCK / FAILED / SUPERSEDED, `qtyMoved`, `attempts`, `error`).

quality-service consumes (queue `quality-service.events`): `warehouse.receipt_created|shipment_batches|quality_tasks_planned|quality_task_updated.v1`. warehouse-service now also consumes `quality.spec_changed|batch_state_changed|decision_requested|decision_retry_requested.v1`; notification-service consumes `quality.coa_published|batch_recalled.v1`.

### Published by vet-service (D-63; phases 3–8, 2026-11-28 / 29)

Transactional outbox (shared `outbox_events` + relay). Ids, codes and statuses only — no names, phones or clinical text.

| Type                                 | When                                                                       | Data                                                                                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vet.refund_requested.v1`            | A paid consult reached a refunding terminal state (once per consult)       | `sourceRef` (`consult:<id>:refund`), `paymentId`, `referenceType`, `referenceId`, `amountPaise`, `reason`, `requestedBy` (null = system)                                                      |
| `vet.consultation_status_changed.v1` | BOOKED, WAITING, ASSIGNED, IN_PROGRESS, COMPLETED and every terminal state | `consultationId`, `consultNo`, `farmId`, `farmerUserId`, `vetId`, `bookingType`, `mode`, `from`, `to`, `slotStart`, `reason`, `variantId`? (D-76; consumer: order-service blocked-Rx routing) |
| `vet.consultation_reminder.v1`       | `reminderMinutesBefore` before a BOOKED slot (once)                        | `consultationId`, `consultNo`, `farmerUserId`, `vetId`, `slotStart`, `mode`, `minutesBefore`, `whatsapp`                                                                                      |

| `vet.chat_message_unread.v1` | 20 s after chat messages a user has not received (collapsed) | `conversationId`, `userId`, `role`, `unread`, `lastSeq`, `recipientApp?` (D-81, VET role: VET app or INTERNAL web panel; absent = INTERNAL) |
| `vet.notes_reminder.v1` | Clinical notes not final 12 h / 20 h / 24 h (overdue) after the consult | `consultationId`, `vetId`, `vetUserId?`, `recipientApp?` (D-81; absent = INTERNAL), `stage`, `overdue`, `hoursSinceEnd` |
| `vet.prescription_issued.v1` | A prescription was signed | `rxId`, `rxNo`, `farmId`, `farmerUserId`, `vetId`, `consultationId`, `itemCount`, `isAntimicrobial`, `validTill` |
| `vet.rx_reminder.v1` | An issued Rx is not bought after 6 h / 24 h / 48 h (once per stage) | `rxId`, `rxNo`, `farmId`, `farmerUserId`, `stage` |
| `vet.repeat_cycle_due.v1` | An auto-repeat cycle opened for payment (once per cycle) | `planId`, `cycleId`, `cycleNo`, `rxId`, `farmerUserId`, `dueOn`, `cutoffAt` |
| `vet.lab_booking_status_changed.v1` | A lab booking changed status | `bookingId`, `bookingNo`, `farmId`, `farmerUserId`, `vetId`, `from`, `to`, `reasonCode`, `by` (FARMER / STAFF / SYSTEM) |
| `vet.application_submitted.v1` | D-81: a FarmX Vet app application was submitted (again after NEEDS_CHANGES: `resubmitted`) | `applicationId`, `applicantUserId`, `source` (VET_APP / FARMER_APP), `resubmitted` |
| `vet.application_decided.v1` | D-81: staff approved, rejected or asked for changes | `applicationId`, `applicantUserId`, `source`, `status` (APPROVED / REJECTED / NEEDS_CHANGES), `vetId` (APPROVED only) |
| `vet.registration_expiring.v1` | D-81: a linked vet's council registration ends in 30 / 7 / 1 days (once per stage; daily `registration-expiry` job) | `vetId`, `userId`, `recipientApp` (VET / INTERNAL), `validTill`, `daysLeft` |

The three D-81 events have no consumer yet: notification-service picks them up in D-81 P2 (pushes to app VET or ADMIN by `recipientApp` / the linked account).

Consumers: payment-service (`vet.refund_requested.v1` → refund; `sourceRef` dedups; system decision, no manual approval; consult `consult:<id>:refund`, lab `lab:<id>:refund`). notification-service (every other event; push / in-app; templates `vet.*`; a farmer is never told about their own lab action; WhatsApp is Future).

### Consumed by vet-service (D-63)

D-81 (same queue, inbox dedup, one transaction): `user.status_changed.v1` → a linked vet whose account becomes PENDING_DELETION, SUSPENDED or DEACTIVATED is put on hold (offline, hidden from farmers, no new bookings); ACTIVE again lifts the hold. `user.deleted.v1` → the vet becomes INACTIVE and anonymous (photo, bio, clinic address, renewal file gone; account unlinked); name, registration, signed prescriptions and notes stay as legal records. The same event also closes that user's vet applications: open ones become WITHDRAWN, and every one loses phone, email, photo, bio, clinic address and documents (name, registration and decisions stay; one `vet_application.applicant_deleted` audit row each; the uploaded media objects are not deleted yet, listed as Future).

Queue `vet-service.events` (inbox dedup): `payment.vet_service_captured.v1` → PENDING_PAYMENT → BOOKED / WAITING; after PAYMENT_FAILED the late-capture path books the slot again (savepoint + EXCLUDE, vet still offers it, farmer has not rebooked) or refunds; a capture on a cancelled / expired consult or a wrong amount → refund. `payment.vet_service_failed.v1` with `final: true` → PAYMENT_FAILED. `payment.vet_service_refunded.v1` → the consult's refund status. `referenceType` LAB_BOOKING goes to the lab handlers instead (capture → PICKUP_SCHEDULED; after PAYMENT_FAILED only if the pickup place is still free, else refund).

`order.confirmed.v1` → Rx dispense commit (late commit re-checks the cap; a cancelled / superseded / expired Rx → automatic line refund). `order.cancelled|failed|rejected.v1` → release before confirmation, reversal (once per event) after it; an unpaid cycle order that died → cycle SKIPPED (CANCELLED while the plan is being stopped). `order.paid.v1` / `order.delivered.v1` → auto-repeat cycle PAID / DELIVERED. `farm.facts_changed.v1` → forget cached farm access at once and kick sockets of users who may have lost it.

vet-service calls order-service `/internal/orders/:id/cancel-unpaid` (a stopped plan; PAID wins under the order lock) and `/internal/orders/:id/rx-line-cancel` (refund one Rx line; idempotent per `sourceRef`).

### logistics-service (D-67)

Published (outbox, ids only): `logistics.eligibility_changed.v1` `{ subjectType DRIVER|VEHICLE, subjectId, eligible, coldEligible, reasons[], validUntil, version }` → warehouse-service keeps the highest `version` on the driver / vehicle (trip guards for app drivers). `logistics.document_status_changed.v1` `{ documentId, ownerType, ownerId, userId, docType, change SUBMITTED|APPROVED|REJECTED|DUE_SOON|EXPIRED, validUntil }` → notification-service (Phase 8). `logistics.trip_response.v1` `{ tripId, driverId, assignmentVersion, response ACCEPTED|DECLINED, reason, at }` → warehouse shows the driver's answer (stale `assignmentVersion` ignored). `logistics.custody_changed.v1` `{ custodyId, tripId, kind PICKUP|DROP, stopRef, status SUBMITTED|ACCEPTED|REJECTED|CANCELLED, driverId, vehicleId, assignmentVersion, packageIds[], at }` → warehouse applies ACCEPTED only when driver, vehicle and `assignmentVersion` match a PLANNED / LOADING trip: it marks custody and issues the PACKED assets (once per custody). `logistics.exception_raised.v1` `{ exceptionId, type, severity, refType, refId, warehouseId, driverId, tripId, shipmentId }` → notification-service (Phase 8).

warehouse-service publishes fleet snapshots for it (ids and codes, never names or phones; the newest `version` wins): `dispatch.driver_changed.v1` `{ driverId, userId (= appUserId), warehouseId, carrierId, driverType, defaultVehicleId, status, version }`, `dispatch.vehicle_changed.v1` `{ vehicleId, regNo, warehouseId, carrierId, vehicleClass, refrigerated, status, version }`, `dispatch.trip_changed.v1` `{ tripId, tripNo, warehouseId, type, status, driverId, vehicleId, assignmentVersion, changes[CREATED|ASSIGNMENT|STATUS|SHIPMENTS|SCHEDULE], shipmentIds, plannedDepartAt, departedAt, completedAt, version }`. `dispatch.trip_assets_reconciled.v1` `{ tripId, warehouseId, driverId, returned, lostAssetIds[], confirmedAt }` after the warehouse confirms a trip's asset returns (logistics deducts LOST assets in Phase 6; not consumed yet).

D-67 Phases 6–8 — logistics also publishes `logistics.statement_status_changed.v1` `{ statementId, driverId, userId, date, status, payablePaise, at }` (D-84: `status` = `PAYMENT_RETURNED` when the bank sent a payment back and the statement is due again), `logistics.bank_account_status_changed.v1` `{ bankAccountId, driverId, userId, status, isChange, at }` and `logistics.trip_assigned.v1` `{ tripId, tripNo, driverId, userId, warehouseId, plannedDepartAt, at }`; `logistics.custody_changed.v1` now carries the driver's `userId` too (optional). notification-service consumes them with `logistics.document_status_changed.v1`, `logistics.custody_changed.v1` and `logistics.exception_raised.v1` (driver pushes, LOG / finance alerts). payment-service publishes `payout.status_changed.v1` `{ payoutId, sourceType, sourceRef, status QUEUED|PROCESSING|PROCESSED|FAILED|REVERSED, reason, utr, amountPaise, at }` and `payout.fund_account_status_changed.v1` `{ fundAccountId, ownerType, ownerId, status VERIFIED|FAILED, nameMatch, failureReason, at }` → logistics (statements, bank). logistics also binds `dispatch.trip_assets_reconciled.v1` (lost shippers → deductions).

D-80 P3 (delivery fee engine) — logistics publishes `logistics.delivery_rates_published.v1` `{ version, publishedAt, rates }` (the full approved snapshot from `@farmx/infra/delivery` `DeliveryRates`: settings incl. fuel, active vehicle types, buyer rate cards, courier zones, bulk card, vehicle costs; versions only go up, a published version never changes, consumers keep every version) and `logistics.delivery_lanes_changed.v1` `{ warehouseId, laneVersion, chunk, of, lanes[≤1000]{ pinCode, roadKm, deliveryDays, outOfRoutePaise, estimated } }` (the complete lane set of one warehouse; `laneVersion` is its own counter; consumers upsert rows when the version is newer, record each `(warehouseId, laneVersion, chunk)` once and delete older-version rows only when the distinct chunks = `of`). order-service consumes both (fee read models); since P5 inventory-service (cheapest-warehouse planning) and warehouse-service (split screen cost) consume both too. After a deploy that adds a consumer run `lanes:rebuild -- --resend` in logistics once: it sends the live rate version and every lane set again.

Queue `logistics-service.events` (inbox dedup) binds those three + `user.deleted.v1` (anonymise the profile, delete documents and files). Handler order: drivers projection → documents (eligibility) → trips → custody (reassign / cancel before departure cancels the live custody). warehouse-service binds `logistics.eligibility_changed.v1`, `logistics.trip_response.v1` and `logistics.custody_changed.v1`. Resync: `/internal/wms/driver/sync/drivers|vehicles|trips` (same snapshots, paged by id).

### Consumed by search-service (D-66)

Queue `search-service.events` (inbox dedup). Every event only queues an index task (`generation + 1`); the worker then re-reads the owner's `/internal/…/search-docs` route, so payloads are triggers, never data. `product.variant_created|updated|deactivated.v1`, `product.published.v1`, `product.suspended.v1`, `product.rating_changed.v1`, `product.updated.v1` → product; `product.disease_changed.v1` → disease; `warehouse.upserted.v1` → warehouse; `warehouse.stock_changed.v1` → one task per line (`<warehouseId>:<variantId>`); `warehouse.stock_cutover.v1` ACTIVE / ROLLED_BACK → full inventory reindex; `order.placed|paid|confirmed|rejected|cancelled|failed|delivered|delivery_updated.v1` → order; `vet.prescription_issued.v1` → prescription; `user.deleted.v1` → the user's search history is detached (rows stay for analytics without the id). search-service publishes nothing.

### ads-service (D-73)

Published (outbox, ids and codes only): `ads.booking_status_changed.v1` `{ bookingId, bookingNo, advertiserId, placementCode, from, to, codes[], gate }` (every booking move; vendor + staff notifications), `ads.hold_expiring.v1` `{ bookingId, bookingNo, advertiserId, holdExpiresAt }` (3 min before a seat hold ends), `ads.review_sla_breached.v1` `{ bookingId, bookingNo, gate AUTHORIZATION|VALIDATION|CLINICAL, slaDueAt }` (once per gate), `ads.licence_expiring.v1` `{ advertiserId, licenceType, expiresOn, daysLeft 90|60|30 }`, `ads.adjustment_status_changed.v1` `{ adjustmentId, adjustmentNo, advertiserId, kind CREDIT|MAKE_GOOD|WALLET_REFUND, from, to, amountPaise }`, `ads.report_ready.v1` `{ scheduleId, advertiserId, userId, period, format xlsx|pdf }` (scheduled vendor report: the app opens the export link, no file in the message) and `ads.refund_requested.v1` `{ sourceRef, paymentId, referenceType, referenceId, amountPaise, reason, requestedBy }` → payment-service refunds to the card / UPI, and `ads.attribution_changed.v1` `{ orderId, lines[{ variantId, kind AD|LEAD, quantity, reversed }] }` (D-76 #2: the order's full attribution snapshot after attributing at confirmation or a cancellation reversal, taken under a per-order advisory lock so snapshots leave in commit order; launch backfill `pnpm --filter @farmx/ads-service republish:attributions`) → order-service `order_ad_lines` (newest `occurredAt` wins; GMV by channel AD_CLICK / SALES_CALL). notification-service consumes the first six (`events.ads.ts`, 23 templates; vendor audience = users of the VENDOR scope).

payment-service publishes `payment.ads_captured.v1`, `payment.ads_failed.v1` and `payment.ads_refunded.v1` (purpose ADS: AD_BOOKING / AD_TOPUP; refunds PROCESSED / FAILED). Queue `ads-service.events` (inbox dedup) binds them plus `inventory.availability_changed.v1` (`byNode`: per-depot serving), `product.published|suspended|variant_deactivated.v1`, `quality.batch_recalled.v1`, `pricing.price_changed.v1` (live chip), `farm.facts_changed.v1` (targeting cache), `order.confirmed|cancelled|rejected.v1` (attribution; a job reads `/internal/orders/:id`), `call.booking_created.v1` (lead attribution; published by call-service since D-79 P9), `user.deleted.v1`, `order.paid.v1` (marketplace GMV counter for the take rate) and `support.ticket_created.v1` (`topicCode` in `ADS_SUPPORT_TOPICS` → ad tickets counter).

### D-77 (built 2026-12-11): transfers, quality, returns, settlement

| Event                                                            | Publisher | When                                                                                                                                                                                                                                  | Data (key fields)                                                                                                                                                                                                                                                                                    | Consumers                                                                |
| ---------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `warehouse.exception_escalated.v1`                               | warehouse | SLA passed (auto) or staff escalate                                                                                                                                                                                                   | `exceptionId`, `exNo`, `warehouseId`, `type`, `severity`, `level`, `permission`, `title`, `auto`, `escalatedAt`                                                                                                                                                                                      | notification-service (`permission` at the warehouse; CRITICAL needs ack) |
| `warehouse.cold_excursion_escalated.v1`                          | warehouse | cold-room excursion reaches a level                                                                                                                                                                                                   | `excursionId`, `excNo`, `warehouseId`, `level`, `title`, `peakC`                                                                                                                                                                                                                                     | notification-service (`cold_chain.view` at the warehouse)                |
| `warehouse.sor_return_due.v1`                                    | warehouse | daily SOR ageing job: within 30 days (`DUE`) or return drafted (`RTV`)                                                                                                                                                                | `vendorId`, `warehouseId`, `step`, `batches`, `units`, `firstDueOn`, `rtvIds`                                                                                                                                                                                                                        | notification-service (`receiving.debit_note_manage` at the warehouse)    |
| `warehouse.vendor_charge_raised.v1`                              | warehouse | SOR storage per day (D-84: a write-off no longer charges the vendor)                                                                                                                                                                  | `kind WRITE_OFF\|STORAGE`, `sourceRef` (dedupe), `sourceId`, `sourceNo`, `vendorId`, `warehouseId`, `variantId`, `qty`, `amountPaise` (text), `reasonCode`, `raisedAt`                                                                                                                               | vendor-service (deduction PENDING_APPROVAL, unique kind + sourceRef)     |
| `warehouse.title_transferred.v1` / `warehouse.title_reversed.v1` | warehouse | title event written (TRANSFER at the rule trigger, LOSS at a FarmX-borne write-off / transit claim; REVERSAL on cancel, or when a returned or lost unit is decided to be the vendor's; KEPT when FarmX or the carrier bears it, D-84) | ids only: `titleEventId`, `kind`, `vendorId` (facts via `GET /internal/wms/title-events/:id`)                                                                                                                                                                                                        | vendor-service (payable PENDING_PRICING, unique titleEventId)            |
| `warehouse.return_updated.v1`                                    | warehouse | every return change (versioned snapshot; RTO first seen here)                                                                                                                                                                         | `returnId`, `returnNo`, `orderReturnId`, `type`, `status`, `version`, `orderId`, `shipmentId`, `warehouseId`, `lines[{orderLineNo, variantId, qty, receivedQty, acceptedQty}]`, `buyerFault?` (D-80: the warehouse checked who caused a failed delivery; true → the charge is taken from the refund) | order-service (newest `version` wins)                                    |
| `order.return_approved.v1`                                       | order     | customer return approved                                                                                                                                                                                                              | `returnId`, `returnNo`, `orderId`, `orderNo`, `shipmentId`, `biological`, `reasonCode?` (D-84: the customer's reason, suggests who pays), `lines[{orderLineNo, variantId, qty}]`, `approvedAt`                                                                                                       | warehouse-service (expected return)                                      |
| `quality.batch_recalled.v1` (+ `resend`)                         | quality   | recall case approved; resend round > 0 = reminder                                                                                                                                                                                     | existing fields + optional `resend`                                                                                                                                                                                                                                                                  | notification-service                                                     |
| `settlement.exposure_alert.v1`                                   | vendor    | unpaid vendor money at or above the ceiling, once per IST day                                                                                                                                                                         | `day`, `exposurePaise`, `ceilingPaise` (text), `vendors`                                                                                                                                                                                                                                             | notification-service (admin push, `settlements.approve`)                 |

Queue `vendor-service.events` (inbox dedup) binds the three warehouse events above. No event carries bank data.

### D-79 (built 2026-12-15): vendor platform

| Event                                   | Publisher | When                                                                                                                                    | Data (key fields)                                                                                                                                                             | Consumers                                                                                                                    |
| --------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `vendor.profile_updated.v1`             | vendor    | any identity / licence / KYC / status change (full snapshot)                                                                            | `vendorId`, `version`, names, `gstin`, `stateCode`, `phone`, `email`, `status`, `kycStatus`, `licences[]` (verified), `coverage{categoryId: date\|null}`, `licenceValidUntil` | warehouse (vendor master), ads (advertiser + coverage), product (coverage → listing suspensions); newest `version` wins      |
| `vendor.notice.v1`                      | vendor    | every vendor-facing change (application, agreement, licence, invoice, quotation, PO, catalogue, liquidation, export ready, lead digest) | `vendorId`, `kind`, `permission`, `ref`, `vars` (no KYC numbers), `key` (dedupe), optional `userIds` (≤ 100, already checked to belong to the vendor)                         | notification-service (`events.vendor.ts`, template `vendor.notice`, IN_APP + EMAIL to holders of `permission` at the vendor) |
| `warehouse.vendor_supply_changed.v1`    | warehouse | vendor ↔ variant supply list changed                                                                                                    | `vendorId`, `version`, `variantIds[]` (full list)                                                                                                                             | product-service (supply projection)                                                                                          |
| `warehouse.vendor_documents_checked.v1` | warehouse | gate checked a vendor ASN's papers or asked for one (#214–215)                                                                          | `vendorId`, `asnId`, `vendorAsnRef` (= dispatchNo), `results[]`, `missing[]`, `notify`                                                                                        | vendor-service (dispatch papers + notice)                                                                                    |
| `warehouse.vendor_po_changed.v1`        | warehouse | vendor PO approved / rejected / sent back / cancelled / closed                                                                          | `poId`, `requestNo`, `poNo`, `vendorId`, `status`, `change`, `note`                                                                                                           | vendor-service (quotation link + notice)                                                                                     |
| `warehouse.vendor_damage_changed.v1`    | warehouse | damage incident on vendor stock raised / executed / cancelled                                                                           | `incidentId`, `incidentNo`, `vendorId`, `warehouseId`, `status`, `change`, `units`                                                                                            | vendor-service (notice, link /damaged-goods)                                                                                 |
| `call.booking_created.v1`               | call      | a customer booked a sales call (lead created)                                                                                           | `bookingId`, `userId`, `productId`, `createdAt`                                                                                                                               | ads-service (lead attribution)                                                                                               |

`warehouse.grn_posted.v1` is also bound by vendor-service (GRN posted / short → vendor notice, three-way match). Ads events keep `advertiserId` and carry `vendorId` once linked. No D-79 event carries KYC numbers, bank data or phone numbers.

### Pending design

- **`user.password_reset_requested.v1`.** Plan 02 lists this event, but the OTP code must never
  travel in an event. The open decision is whether auth-service sends OTPs itself through an SMS
  provider, or calls the notification service over internal HTTP. Either way, no event carries the
  code.
- **Role or permission changes.** These stay inside auth-service for now. Other services get
  permissions from the access token, not from events.

## Adding an event

1. Add the type and payload interface to the producer's `contracts/<producer>.events.ts`, and
   extend its `*_EVENTS` and `*EventMap`.
2. Add a row to the catalog above.
3. Write the outbox row in the same transaction as the business change (Phase 2 helper).
4. Consumers: create a queue named `<service>.<purpose>`, bind it to the routing key, and handle
   the event idempotently using the inbox.
