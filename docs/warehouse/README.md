# Warehouse portal backend: warehouse-service (:3014, D-56)

For the frontend team building the warehouse portal (Login + Multi-Warehouse). Every path below is
on the gateway (`/v1/...`); all responses use the standard envelope. Swagger: `/api-docs`, tags
**Admin Warehouses**, **Admin Warehouse Service Areas**, **Admin Warehouse Storage**, **Admin
Warehouse Dock & Yard**, **Admin Warehouse Calendar**, **Admin Warehouse Storage Rules**, **Admin
Warehouse Team**, **Warehouse Portal**.

## Status

| Phase | Scope                                                                                                    | State |
| ----- | -------------------------------------------------------------------------------------------------------- | ----- |
| P0    | Warehouse-scoped permissions, invite-only staff, event contracts                                         | ✅    |
| P1    | warehouse-service, warehouse master + wizard step 1 + status, service areas, portal shell                | ✅    |
| P2    | Storage (zones/racks/bins), dock & yard, calendar & shifts, storage rules, team                          | ✅    |
| P3    | Stock / capacity numbers, W2.03 overview, active orders                                                  | ✅    |
| D-57a | Stock W4.00–W4.11, interim inbound, restock / transfers, cutover (Phases 1–2)                            | ✅    |
| D-57b | Fulfilment W3.01–W3.16, W3.18 prepaid, W3.19 views, dispatch, delivery, routing, ATP, split (Phases 3–5) | ✅    |
| D-62  | Gate & weighbridge (W5)                                                                                  | ✅    |
| D-74  | Warehouse Figma v2 (W1, W6, W7, W8, W13)                                                                 | ✅    |
| D-75  | Warehouse Figma v3: fulfilment control, picking, packing, dispatch wizard, fleet (05, 06, 07, W11, W18)  | ✅    |

`GET /v1/admin/wms/me` → `modules` tells the UI which screens have a backend today.

## Login (auth-service)

| Screen element                                    | API                                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Sign in                                           | `POST /v1/auth/auth/admin/login` → tokens, `mfa_required`, or `mfa_enrollment_required`          |
| Wrong email / password                            | 401 "Invalid credentials" (show "The email or password is incorrect.")                           |
| Locked / too many attempts                        | 403 / 429 (`retry-after`)                                                                        |
| MFA code                                          | `POST /v1/auth/auth/mfa/verify`                                                                  |
| Forgot / reset password                           | `POST /v1/auth/auth/password/forgot`, `/reset`                                                   |
| **Accept invitation** (replaces "Create account") | `POST /v1/auth/auth/invitations/accept {email, code, newPassword}` → 204, then sign in           |
| Password hint                                     | 12+ characters, 3 of: lower, upper, digit, symbol (not "Minimum 8")                              |
| After login                                       | `GET /v1/admin/wms/me` (switcher, sidebar, "No warehouse access yet" when `warehouses` is empty) |
| Header search                                     | `GET /v1/admin/wms/search?q=` (warehouses; a 6-digit PIN also shows who serves it)               |
| Notification bell                                 | notification-service `/v1/notifications`                                                         |

Staff accounts are **invite-only**: a manager adds them from Warehouse Team; they get a
6-digit code by email (48 h).

## W2.01 All Warehouses

| Element                                       | API                                                                                 |
| --------------------------------------------- | ----------------------------------------------------------------------------------- |
| KPI cards                                     | `GET /v1/admin/warehouses/summary` (stock units, used kg, capacity %, `asOf`)       |
| Table, search, type/status/state/city filters | `GET /v1/admin/warehouses?q&type&status&stateCode&city&cursor&limit` → `meta.total` |
| Export                                        | `GET /v1/admin/warehouses/export.csv` (same filters)                                |
| View / Configure                              | `GET /v1/admin/warehouses/:id`                                                      |

## W2.02 Add Warehouse wizard

| Step / element      | API                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| Form dropdowns      | `GET /v1/admin/warehouses/lookups` (states, temperature classes, types, statuses, priorities)  |
| Code check          | `GET /v1/admin/warehouses/code-availability?code=`                                             |
| Manager picker      | auth `GET /v1/auth/admin/users?userType=INTERNAL&status=ACTIVE&q=`                             |
| 1 Basic details     | `POST /v1/admin/warehouses` (SETUP draft); edits `PATCH /:id {expectedVersion, …}`             |
| 2 Service area      | see W2.04                                                                                      |
| 3 Storage, 4 Team   | see W2.05 and Warehouse Team                                                                   |
| 5 Review / Activate | `GET /:id` (`setup.steps`), `POST /:id/activate {expectedVersion}` (422 lists what is missing) |
| Discard draft       | `DELETE /:id?expectedVersion=`                                                                 |

Capacity: `{value, unit: KG|TONNES}`, stored and returned as `capacityKg`. Temperature
capability is multi-select. Phone: 10 digits (stored +91…).

## W2.03 Warehouse details (header)

`GET /v1/admin/warehouses/:id`: name, status, code, address, manager, capacity, temperature
classes, `reviewFields` (imported warehouses: show "Imported data to confirm"; confirm with
`PATCH {confirm: [...]}` or by editing). Status actions: `POST /:id/limit | deactivate | reactivate`
(reason required for limit / deactivate). Deactivate answers 409 `HAS_OPEN_ORDERS` while orders are
still to be fulfilled there. `stock` + `capacityUsedPct` = latest snapshot.

| Element                       | API                                                                                                  |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| Overview cards + status board | `GET /v1/admin/warehouses/:id/overview`                                                              |
| Stock tab + category donut    | `GET /v1/admin/warehouses/:id/stock-by-category`                                                     |
| Active Orders tab             | `GET /v1/admin/warehouses/:id/orders?status=OPEN\|NEW\|ALLOCATED\|DELIVERED\|CANCELLED&cursor&limit` |
| Transfers / Performance tabs  | not built (W12 / W3, W9, W11): overview returns null with `modules` flags                            |

- Stock figures refresh every minute (`asOf`). `stale: true` = inventory has not answered for 3
  refreshes; keep showing the numbers with a "last updated" note.
- Capacity is weight-based. When `weightKnownPct` < 100, show "based on X% of stock with known
  weight"; `unweighedSkus` = SKUs the product team must give a pack weight.
- Status board: Receiving & Dispatch (OPERATIONAL / LIMITED / CLOSED_TODAY / INACTIVE), Cold
  Storage (OPERATIONAL / MAINTENANCE / NOT_CONFIGURED), System Sync (CONNECTED / DELAYED / NO_DATA).

## W2.04 Service Area

| Element                                      | API                                                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| KPIs + table                                 | `GET /v1/admin/warehouses/:id/service-areas` (`coverageVersion` = expectedVersion for writes)                  |
| District dropdown                            | `GET /v1/admin/warehouses/lookups/districts?stateCode=` (suggestions; new names allowed)                       |
| Add area                                     | `POST /:id/service-areas {expectedVersion, stateCode, district, priority, pins: ['411001-411045', '411050']}`  |
| Edit (priority, district, add / remove PINs) | `PATCH /:id/service-areas/:areaId`                                                                             |
| Delete one / bulk                            | `DELETE /:id/service-areas/:areaId?expectedVersion=` · `DELETE /:id/service-areas?ids=a,b&expectedVersion=`    |
| Edit form PINs                               | `GET /:id/service-areas/:areaId` (`pins`, `ranges`)                                                            |
| "Move to district" (imported PINs)           | `POST /:id/service-areas/:areaId/reassign {expectedVersion, all: true \| pins, stateCode, district, priority}` |
| Routing preview                              | `GET /v1/admin/warehouses/coverage/:pinCode`                                                                   |

Map view: colour districts by `priority`; district boundaries are a frontend asset.

## W2.05 Storage Setup (wizard step 3)

All paths below are under `/v1/admin/warehouses/:id`. Writes need `warehouse.configure`; edits of
zones and racks send `expectedVersion`.

| Element                         | API                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Layout grid + legend            | `GET /storage/layout` (zones → racks → bins: codes, temperature class, status)                          |
| Zones table / add / edit / del  | `GET /zones` · `POST /zones` · `PATCH /zones/:zoneId` · `DELETE /zones/:zoneId`                         |
| Racks table (zone filter)       | `GET /racks?zoneId=` (available weight, volume and %)                                                   |
| Add rack (+ auto bins)          | `POST /zones/:zoneId/racks {maxWeightKg, volumeM3, generateBins?: {count, maxWeightKg, volumeM3}}`      |
| Edit / delete rack              | `PATCH /racks/:rackId` · `DELETE /racks/:rackId`                                                        |
| Bins table (rack / zone filter) | `GET /bins?rackId&zoneId&cursor&limit`                                                                  |
| Add bins                        | `POST /racks/:rackId/bins {count, maxWeightKg, volumeM3}` or `{bins: [{code?, maxWeightKg, volumeM3}]}` |
| Edit / delete bin               | `PATCH /bins/:binId` · `DELETE /bins/:binId`                                                            |

- Codes are generated when left out: zone `A` → racks `A-01…` → bins `A-01-01…` (≤ 200 bins per call).
- The bins of a rack never exceed its weight or volume: 409 `RACK_CAPACITY_EXCEEDED` with what is left.
- A zone with racks, or a rack with bins: 409 `NOT_EMPTY`. Bin `used*` stays 0 until put-away (W8).

## Warehouse Team (wizard step 4, W2.06)

| Element                | API                                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Table                  | `GET /:id/team` (role, phone, work areas, document status, status, account INVITED / ACTIVE)                      |
| + Add Employee         | `POST /:id/team {fullName, email, phone?, roleId, workAreas[], shiftId?}` → invitation email (48 h)               |
| Edit                   | `PATCH /:id/team/:userId {phone?, workAreas?, shiftId?, roleId?}`                                                 |
| Remove                 | `DELETE /:id/team/:userId {reason}` (roles here revoked; the row stays INACTIVE)                                  |
| Resend invite          | `POST /:id/team/:userId/resend-invite`                                                                            |
| Upload a document      | media-service `POST /v1/upload?purpose=staff_document`, then `PUT /:id/team/:userId/documents {docType, receipt}` |
| View documents         | `GET /:id/team/:userId/documents` (5-minute signed URLs)                                                          |
| Role permissions panel | `GET /v1/admin/warehouses/team/roles` → **read-only** (`editable: false`)                                         |

- Team writes need `warehouse.team_manage` at that warehouse. The role can grant nothing the
  manager lacks there (403 `PRIVILEGE_ESCALATION`).
- Roles are global templates. Edit them only in the central console: auth
  `GET /v1/auth/admin/roles/:id/usage` ("used by N staff in M warehouses"), then
  `PUT /admin/roles/:id/permissions`.
- Document status is COMPLETE when ID proof, address proof and photo are uploaded (JPEG, PNG, WebP
  or PDF, ≤ 10 MB, virus-scanned).

## W2.07 Dock & Yard

| Element                  | API                                                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| KPIs                     | `GET /:id/dock-yard` (doors total / active / busy / inactive, staging, yard, `unloadingCapacity[]`)                                            |
| Dock doors tab           | `GET /:id/dock-doors` (`displayStatus` AVAILABLE / BUSY / INACTIVE, `currentUse`)                                                              |
| Add / edit / delete door | `POST /:id/dock-doors` · `PATCH /:id/dock-doors/:doorId {expectedVersion, …}` · `DELETE …`                                                     |
| Mark busy                | `POST /:id/dock-doors/:doorId/bookings {refNo, direction, loadQty, plannedStart, plannedEnd}`, then `POST /:id/dock-bookings/:bookingId/start` |
| Mark free / cancel       | `POST /:id/dock-bookings/:bookingId/complete` · `…/cancel`                                                                                     |
| Unloading capacity tab   | `GET /:id/dock-bookings?date=YYYY-MM-DD` + the `dock-yard` summary                                                                             |
| Staging areas tab        | `GET` / `POST /:id/staging-areas` · `PATCH` / `DELETE /:id/staging-areas/:stagingId`                                                           |
| Yard slots tab           | `GET` / `POST /:id/yard-slots` · `PATCH` / `DELETE /:id/yard-slots/:slotId`                                                                    |
| Yard in / out            | `POST /:id/yard-slots/:slotId/occupy {vehicleNo}` · `POST /:id/yard-slots/:slotId/release`                                                     |

- `unloadingCapacity` has one line per unit (TONNES, PALLETS). Show them separately; never add
  them. A booking's `loadQty` is in its door's unit.
- Overlapping open bookings on one door: 409 `DOCK_BUSY` (the database enforces it too).
- Changing a door's unit while it has open bookings: 409 `DOOR_HAS_BOOKINGS`.
- Bookings and yard moves need `warehouse.operate`; door, staging and slot setup needs
  `warehouse.configure`.

## W2.09 Operating Calendar & Shifts

| Element                    | API                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| KPIs + weekly grid + lists | `GET /:id/calendar` (`today`, `operatingHours[7]`, `cutoffs`, `shifts`, `holidays`, `upcomingHolidays`) |
| Edit working hours         | `PUT /:id/operating-hours {days: [{isoDay, isOpen, opensAt, closesAt}]}` (all 7 days)                   |
| Cut-off box                | `PUT /:id/cutoffs {cutoffs: [{type, cutoffTime}]}`                                                      |
| Shifts                     | `POST /:id/shifts` · `PATCH /:id/shifts/:shiftId {expectedVersion, …}` · `DELETE …`                     |
| Holidays                   | `POST /:id/holidays` · `PATCH /:id/holidays/:holidayId` · `DELETE …`                                    |

Times are `HH:mm` in the warehouse timezone. A shift ends after it starts unless `overnight`, and
its break falls inside it. One holiday per date (409 `DUPLICATE_DATE`); `LIMITED` needs
`limitedFrom` and `limitedTo`.

## W2.08 Storage Compatibility Rules

| Element             | API                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------- |
| KPIs                | `GET /:id/storage-rules/summary`                                                          |
| Tabs (rule type)    | `GET /:id/storage-rules?type=` (SEGREGATION, HAZARD_CLASS, FOOD_GRADE_ZONE, INCOMPATIBLE) |
| Add / edit / delete | `POST /:id/storage-rules` · `PATCH /:ruleId {expectedVersion, …}` · `DELETE /:ruleId`     |
| Category pickers    | catalog `GET /v1/catalog/categories`                                                      |

**Not enforced yet.** Every rule returns `enforcement: "NOT_ENFORCED"` until put-away (W8).

- Show a "Saved, enforced when put-away goes live" badge. Never show "blocked" or "compliant".
- Create and edit return `warnings[]`, e.g. `SAME_ZONE_CONFLICT` (one zone holds both sides, so they
  are 0 m apart). Such rules count as "Items needing review".
- Minimum distance is stored in metres (feet are converted) and measured between zones.

## Permissions (scoped)

`warehouse.view | configure | operate | team_manage` may be granted GLOBALLY or at one warehouse;
`warehouse.create | status_change` are central-only. A warehouse outside the caller's scope
answers **404**; a visible one without the permission answers **403**. Warehouse-scoped staff never
see SETUP drafts.

## Data notes

- The warehouse master moved from inventory-service (same ids). inventory keeps an event-fed copy
  for allocation (`warehouse.upserted.v1`, `warehouse.coverage_replaced.v1`).
- Imported PINs keep their exact old priority in an "Unassigned (imported)" area until an admin
  moves them to a district; imported warehouses list unknown data in `reviewFields`.
- Districts: there is no official district master yet; the lookup suggests names already used.

## D-57 · Order Fulfilment (W3) + In-stock Management (W4)

Generated from the Swagger spec (2026-11-24). Paths are relative: prefix `/v1/admin/wms` (admin panel, GLOBAL)
or `/v1/wms` (warehouse panel, scoped; ✓ in the Panel column). Request / response schemas, permissions and
error codes: gateway `/api-docs`, tags "WMS Admin · <area>" / "WMS Panel · <area>". Every list takes `cursor` or
`page` + `limit`; KPI endpoints take `fresh=true`. Writes on both panels need the permission at that warehouse.

### Stock — W4.00–W4.06, W4.09, W4.10 + interim inbound (receipts, QR, COA, quality, moves, adjustments, thresholds)

| Method | Path                                          | What                                                                      | Panel      |
| ------ | --------------------------------------------- | ------------------------------------------------------------------------- | ---------- |
| GET    | `/stock/adjustments`                          | Adjustments                                                               | ✓          |
| POST   | `/stock/adjustments`                          | Adjust quantities (count correction)                                      | ✓          |
| POST   | `/stock/adjustments/{id}/approve`             | Approve adjustment                                                        | ✓          |
| POST   | `/stock/adjustments/{id}/reject`              | Reject adjustment                                                         | ✓          |
| GET    | `/stock/alerts`                               | W4.06 SKU depletion alerts (all / low / out)                              | ✓          |
| GET    | `/stock/alerts/count`                         | Header badge "Alerts · n"                                                 | ✓          |
| GET    | `/stock/alerts/kpis`                          | W4.06 Depletion KPIs                                                      | ✓          |
| GET    | `/stock/batches/{batchId}`                    | W4.04 Batch header (CN, warehouse, mfg, expiry, bins, ownership, quality) | ✓          |
| PUT    | `/stock/batches/{batchId}/coa`                | Set COA / certificate of a batch                                          | ✓          |
| GET    | `/stock/batches/{batchId}/kpis`               | W4.04 Batch KPIs                                                          | ✓          |
| GET    | `/stock/batches/{batchId}/movements`          | W4.04 Batch movement history                                              | ✓          |
| GET    | `/stock/batches/{batchId}/quality`            | W4.04 COA & quality tab                                                   | ✓          |
| GET    | `/stock/batches/{batchId}/traceability`       | W4.04 Batch overview / traceability                                       | ✓          |
| GET    | `/stock/batches/{batchId}/units`              | W4.04 QR units tab                                                        | ✓          |
| POST   | `/stock/batches/{batchId}/units/generate`     | Generate unit QR for a batch                                              | ✓          |
| GET    | `/stock/category-matrix`                      | Inspect matrix (category × warehouse)                                     | ✓          |
| GET    | `/stock/filter-options`                       | Filter dropdown options (typeahead)                                       | ✓          |
| GET    | `/stock/landing/by-category`                  | W4.00 Stock by category (+ location text, top mover)                      | ✓          |
| GET    | `/stock/landing/kpis`                         | W4.00 In-stock KPIs (total, available, reserved, on hold)                 | ✓          |
| GET    | `/stock/landing/status-mix`                   | W4.00 Stock by status + fulfilment readiness                              | ✓          |
| GET    | `/stock/movements`                            | W4.09 Movement ledger                                                     | ✓          |
| GET    | `/stock/movements/{id}`                       | W4.09 Movement details                                                    | ✓          |
| GET    | `/stock/movements/export.csv`                 | W4.09 Export ledger CSV                                                   | ✓          |
| POST   | `/stock/moves`                                | Move stock to another bin                                                 | ✓          |
| POST   | `/stock/opening/{positionId}/relabel`         | Relabel opening stock into real batches                                   | ✓          |
| GET    | `/stock/overview/kpis`                        | W4.01 KPIs (on hand, available, reserved, QC hold, damaged, quarantined)  | ✓          |
| GET    | `/stock/overview/status-mix`                  | W4.01 Stock status donut                                                  | ✓          |
| GET    | `/stock/overview/warehouses`                  | W4.01 Warehouse stock table (+ share of stock)                            | ✓          |
| GET    | `/stock/ownership`                            | W4.10 Stock by ownership                                                  | ✓          |
| GET    | `/stock/ownership/kpis`                       | W4.10 Ownership KPIs (SOR, FarmX, JIT)                                    | ✓          |
| POST   | `/stock/positions/{id}/owner`                 | Fix the owner of a stock position                                         | ✓          |
| GET    | `/stock/products`                             | Product list (one row per SKU)                                            | ✓          |
| GET    | `/stock/products/{variantId}`                 | W4.03 Product header (image, SKU, brand, category, vendor)                | ✓          |
| GET    | `/stock/products/{variantId}/availability`    | W4.03 Availability tab                                                    | ✓          |
| GET    | `/stock/products/{variantId}/batches`         | W4.03 Batches tab                                                         | ✓          |
| GET    | `/stock/products/{variantId}/kpis`            | W4.03 Product KPIs                                                        | ✓          |
| GET    | `/stock/products/{variantId}/movements`       | W4.03 Movement history                                                    | ✓          |
| GET    | `/stock/products/{variantId}/units`           | Unit QR records of a product                                              | ✓          |
| GET    | `/stock/products/{variantId}/warehouses`      | W4.03 Stock by warehouse                                                  | ✓          |
| GET    | `/stock/products/search`                      | Product list (one row per SKU)                                            | ✓          |
| POST   | `/stock/quality/hold`                         | Quality hold / quarantine                                                 | ✓          |
| POST   | `/stock/quality/release`                      | Quality release (QC hold / quarantine / returned → available)             | ✓          |
| GET    | `/stock/receipts`                             | Receipts (CN list)                                                        | ✓          |
| POST   | `/stock/receipts`                             | Receive stock (CN) / customer return (RT)                                 | ✓          |
| GET    | `/stock/receipts/{id}`                        | Receipt detail                                                            | ✓          |
| GET    | `/stock/records`                              | W4.02 All stock (warehouse × batch × bin × owner)                         | ✓          |
| GET    | `/stock/records/export.csv`                   | W4.02 Export CSV (same filters)                                           | ✓          |
| GET    | `/stock/restock-plan`                         | W4.07 Monthly restock plan                                                | ✓          |
| GET    | `/stock/restock-plan/item`                    | W4.07 Review one plan line                                                | ✓          |
| GET    | `/stock/settings`                             | Stock settings                                                            | admin only |
| PUT    | `/stock/settings`                             | Change stock settings                                                     | admin only |
| POST   | `/stock/status-changes`                       | Change stock status (lifecycle move)                                      | ✓          |
| GET    | `/stock/thresholds/{warehouseId}/{variantId}` | Thresholds of one SKU at a warehouse                                      | ✓          |
| PUT    | `/stock/thresholds/{warehouseId}/{variantId}` | Set thresholds (min, safety, target)                                      | ✓          |
| PUT    | `/stock/thresholds/bulk`                      | Set thresholds for many SKUs                                              | ✓          |
| GET    | `/stock/units/{qrCode}`                       | View one unit (QR)                                                        | ✓          |

### Stock lifecycle — W4.11

| Method | Path                                      | What                                       | Panel      |
| ------ | ----------------------------------------- | ------------------------------------------ | ---------- |
| GET    | `/stock/lifecycle`                        | Lifecycle overview (journey + side states) | ✓          |
| GET    | `/stock/lifecycle/proposals`              | Rule change history (proposals)            | ✓          |
| POST   | `/stock/lifecycle/proposals`              | Propose a transition rule                  | ✓          |
| POST   | `/stock/lifecycle/proposals/{id}/approve` | Approve a transition proposal              | admin only |
| POST   | `/stock/lifecycle/proposals/{id}/reject`  | Reject a transition proposal               | admin only |
| GET    | `/stock/lifecycle/transitions`            | Allowed transitions                        | ✓          |

### Vendors — W4.08 vendors

| Method | Path                     | What                                                              | Panel      |
| ------ | ------------------------ | ----------------------------------------------------------------- | ---------- |
| GET    | `/vendors`               | Vendors                                                           | ✓          |
| POST   | `/vendors`               | Add vendor                                                        | admin only |
| GET    | `/vendors/{id}`          | Vendor detail (+ supplied SKUs)                                   | ✓          |
| PATCH  | `/vendors/{id}`          | Edit vendor                                                       | admin only |
| PUT    | `/vendors/{id}/variants` | Set supplied SKUs (ownership, lead time, MOQ, preferred, unit QR) | admin only |

### Restock & transfers — W4.07, W4.08

| Method | Path                                    | What                                                       | Panel      |
| ------ | --------------------------------------- | ---------------------------------------------------------- | ---------- |
| GET    | `/stock/restock-requests`               | Restock requests (W4.07 Submitted)                         | ✓          |
| POST   | `/stock/restock-requests`               | Create a restock request (draft)                           | ✓          |
| GET    | `/stock/restock-requests/{id}`          | Restock request + approval summary (W4.08)                 | ✓          |
| PATCH  | `/stock/restock-requests/{id}`          | Edit a draft request                                       | ✓          |
| POST   | `/stock/restock-requests/{id}/approve`  | Approve a restock request                                  | admin only |
| POST   | `/stock/restock-requests/{id}/cancel`   | Cancel a request                                           | ✓          |
| POST   | `/stock/restock-requests/{id}/dispatch` | Dispatch an approved transfer (source warehouse)           | ✓          |
| POST   | `/stock/restock-requests/{id}/reject`   | Reject a restock request                                   | admin only |
| POST   | `/stock/restock-requests/{id}/submit`   | Submit for approval (confirm modal)                        | ✓          |
| GET    | `/stock/restock-requests/prefill`       | Prefill products to replenish (W4.01 Plan restock / W4.08) | ✓          |
| GET    | `/stock/transfers`                      | Transfers (in / out)                                       | ✓          |
| GET    | `/stock/transfers/{id}`                 | Transfer detail                                            | ✓          |
| POST   | `/stock/transfers/{id}/receive`         | Receive a transfer (destination)                           | ✓          |

### Stock cutover — D-57a cutover (§2a.1)

| Method | Path                      | What                                   | Panel      |
| ------ | ------------------------- | -------------------------------------- | ---------- |
| GET    | `/stock/cutover`          | Cutover status (inventory → warehouse) | admin only |
| POST   | `/stock/cutover/abort`    | Abort the freeze                       | admin only |
| POST   | `/stock/cutover/freeze`   | Freeze stock writes (cutover step 2)   | admin only |
| POST   | `/stock/cutover/rollback` | Roll back to inventory (≤ 72 h)        | admin only |
| POST   | `/stock/cutover/run`      | Run the cutover (steps 3–6)            | admin only |

### Ops — jobs, DLQ, reconcile

| Method | Path                        | What                       | Panel      |
| ------ | --------------------------- | -------------------------- | ---------- |
| GET    | `/ops/jobs`                 | Background jobs            | admin only |
| POST   | `/ops/jobs/dlq/{id}/replay` | Replay a dead-lettered job | admin only |
| GET    | `/ops/maintenance`          | Maintenance banner         | ✓          |
| GET    | `/ops/reconcile`            | Latest reconcile report    | admin only |

### Order fulfilment — W3.01–W3.04, W3.15 hold

| Method | Path                                                 | What                                      | Panel      |
| ------ | ---------------------------------------------------- | ----------------------------------------- | ---------- |
| GET    | `/fulfilment/dashboard/fulfilment-rate`              | Dashboard: fulfilment-rate donut          | ✓          |
| GET    | `/fulfilment/dashboard/kpis`                         | Dashboard: 5 KPI cards                    | ✓          |
| GET    | `/fulfilment/dashboard/ops-status`                   | Dashboard: ops footer                     | ✓          |
| GET    | `/fulfilment/dashboard/recent-orders`                | Dashboard: recent orders                  | ✓          |
| GET    | `/fulfilment/dashboard/status-mix`                   | Dashboard: order status donut             | ✓          |
| GET    | `/fulfilment/dashboard/status-strip`                 | Dashboard: 8-status strip                 | ✓          |
| GET    | `/fulfilment/dashboard/trend`                        | Dashboard: orders vs fulfilled trend      | ✓          |
| GET    | `/fulfilment/dashboard/warehouse-performance`        | Dashboard: warehouse performance          | ✓          |
| GET    | `/fulfilment/nav-counts`                             | Sidebar badges                            | ✓          |
| GET    | `/fulfilment/orders`                                 | New Orders: list                          | ✓          |
| GET    | `/fulfilment/orders/{orderId}`                       | Order details (header, totals, actions)   | ✓          |
| GET    | `/fulfilment/orders/{orderId}/activity`              | Order activity timeline                   | ✓          |
| POST   | `/fulfilment/orders/{orderId}/allocate`              | Assign to a warehouse (reallocate)        | ✓          |
| GET    | `/fulfilment/orders/{orderId}/allocation-candidates` | Warehouse allocation candidates           | ✓          |
| GET    | `/fulfilment/orders/{orderId}/allocation-map`        | Warehouse allocation map                  | ✓          |
| GET    | `/fulfilment/orders/{orderId}/audit`                 | Order audit trail (W3.15)                 | ✓          |
| GET    | `/fulfilment/orders/{orderId}/customer`              | Order customer & farm                     | ✓          |
| GET    | `/fulfilment/orders/{orderId}/hold`                  | Hold parameters                           | ✓          |
| PATCH  | `/fulfilment/orders/{orderId}/hold`                  | Update hold (override expiration)         | ✓          |
| POST   | `/fulfilment/orders/{orderId}/hold`                  | Hold order                                | ✓          |
| GET    | `/fulfilment/orders/{orderId}/items`                 | Order items                               | ✓          |
| POST   | `/fulfilment/orders/{orderId}/release-hold`          | Release hold (back to picking)            | ✓          |
| GET    | `/fulfilment/orders/{orderId}/shelf-life-check`      | Shelf-life check (W3.15)                  | ✓          |
| GET    | `/fulfilment/orders/filter-options`                  | New Orders: PIN / customer filter options | ✓          |
| GET    | `/fulfilment/orders/kpis`                            | New Orders: KPIs + tab counts             | ✓          |
| GET    | `/fulfilment/reallocations/{id}`                     | Reallocation status                       | ✓          |
| GET    | `/fulfilment/settings`                               | Fulfilment settings                       | admin only |
| PUT    | `/fulfilment/settings`                               | Change fulfilment settings                | admin only |
| GET    | `/fulfilment/shelf-life-rules`                       | Shelf-life rules                          | ✓          |
| POST   | `/fulfilment/shelf-life-rules`                       | Create shelf-life rule                    | admin only |
| DELETE | `/fulfilment/shelf-life-rules/{id}`                  | Delete shelf-life rule                    | admin only |
| PATCH  | `/fulfilment/shelf-life-rules/{id}`                  | Update shelf-life rule                    | admin only |
| GET    | `/ops/reconcile/allocation`                          | Allocation reconcile report               | admin only |
| GET    | `/stock/reservations`                                | Reserved stock list (W4.05)               | ✓          |
| GET    | `/stock/reservations/{allocationId}`                 | Reservation detail                        | ✓          |
| GET    | `/stock/reservations/kpis`                           | Reserved stock KPIs (W4.05)               | ✓          |
| GET    | `/sync-status`                                       | Sync status (Live / SYNC)                 | ✓          |

### Fulfilment floor — W3.05–W3.07

| Method | Path                                                  | What                                  | Panel |
| ------ | ----------------------------------------------------- | ------------------------------------- | ----- |
| GET    | `/fulfilment/operators`                               | Operators (with open-task load)       | ✓     |
| GET    | `/fulfilment/processing`                              | Processing list                       | ✓     |
| POST   | `/fulfilment/processing/bulk`                         | Processing bulk update                | ✓     |
| GET    | `/fulfilment/processing/counts`                       | Processing stage tabs + live batch    | ✓     |
| GET    | `/fulfilment/processing/kpis`                         | Processing footer KPIs                | ✓     |
| GET    | `/fulfilment/shipments/{id}`                          | Shipment header (FEFO / assign)       | ✓     |
| GET    | `/fulfilment/shipments/{id}/allocation-summary`       | Allocation summary                    | ✓     |
| DELETE | `/fulfilment/shipments/{id}/allocations`              | Release allocations                   | ✓     |
| GET    | `/fulfilment/shipments/{id}/allocations`              | Pick list (allocated lots + bins)     | ✓     |
| POST   | `/fulfilment/shipments/{id}/allocations`              | Reserve stock (FEFO)                  | ✓     |
| POST   | `/fulfilment/shipments/{id}/allocations/change-batch` | Change batch                          | ✓     |
| GET    | `/fulfilment/shipments/{id}/lines`                    | Shipment lines (allocated x/y)        | ✓     |
| GET    | `/fulfilment/shipments/{id}/lines/{lineNo}/lots`      | FEFO lots of a line                   | ✓     |
| POST   | `/fulfilment/shipments/{id}/pack`                     | Pack                                  | ✓     |
| POST   | `/fulfilment/shipments/{id}/pick`                     | Pick units                            | ✓     |
| POST   | `/fulfilment/shipments/{id}/pick/complete`            | Pick complete                         | ✓     |
| POST   | `/fulfilment/shipments/{id}/qc`                       | QC result                             | ✓     |
| POST   | `/fulfilment/shipments/{id}/stage`                    | Stage (ready to dispatch)             | ✓     |
| POST   | `/fulfilment/shipments/{id}/tasks`                    | Assign pick-pack task                 | ✓     |
| GET    | `/fulfilment/task-templates/{type}`                   | Checklist template                    | ✓     |
| GET    | `/fulfilment/tasks`                                   | Tasks (my tasks)                      | ✓     |
| GET    | `/fulfilment/tasks/{taskId}`                          | Task detail                           | ✓     |
| PATCH  | `/fulfilment/tasks/{taskId}`                          | Reassign / reprioritise / cancel task | ✓     |
| PUT    | `/fulfilment/tasks/{taskId}/checklist/{key}`          | Tick checklist item                   | ✓     |
| POST   | `/fulfilment/tasks/batch`                             | Create pick batch (waves-lite)        | ✓     |

### Order exceptions — W3.11

| Method | Path                                  | What                                  | Panel      |
| ------ | ------------------------------------- | ------------------------------------- | ---------- |
| GET    | `/fulfilment/exceptions`              | Exceptions list                       | ✓          |
| POST   | `/fulfilment/exceptions`              | Raise an exception                    | ✓          |
| GET    | `/fulfilment/exceptions/{id}`         | Exception detail                      | ✓          |
| PATCH  | `/fulfilment/exceptions/{id}`         | Update exception                      | ✓          |
| POST   | `/fulfilment/exceptions/{id}/resolve` | Resolve exception                     | ✓          |
| POST   | `/fulfilment/exceptions/bulk`         | Mass re-route / hold / close / assign | ✓          |
| GET    | `/fulfilment/exceptions/export.csv`   | Export exceptions (CSV)               | ✓          |
| GET    | `/fulfilment/exceptions/kpis`         | Exceptions KPIs + tabs                | ✓          |
| GET    | `/settings/sop`                       | SOP card                              | ✓          |
| PUT    | `/settings/sop`                       | Edit SOP card                         | admin only |

### Delivery & settlement — W3.09, W3.10

| Method | Path                                             | What                                  | Panel |
| ------ | ------------------------------------------------ | ------------------------------------- | ----- |
| DELETE | `/dispatch/trips/{id}/driver-link`               | Revoke driver trip link               | ✓     |
| POST   | `/dispatch/trips/{id}/driver-link`               | Create 3PL driver trip link           | ✓     |
| GET    | `/exports`                                       | My exports                            | ✓     |
| POST   | `/exports`                                       | Request an export (POD archive / CSV) | ✓     |
| GET    | `/exports/{id}`                                  | Export status                         | ✓     |
| GET    | `/exports/{id}/download`                         | Download export (CSV)                 | ✓     |
| GET    | `/fulfilment/delivered`                          | Delivered orders (W3.09)              | ✓     |
| GET    | `/fulfilment/delivered/kpis`                     | Delivered KPIs                        | ✓     |
| GET    | `/fulfilment/fulfilled`                          | Fulfilled orders (W3.10)              | ✓     |
| GET    | `/fulfilment/fulfilled/kpis`                     | Fulfilled KPIs + tabs (W3.10)         | ✓     |
| POST   | `/fulfilment/shipments/{id}/deliver`             | Deliver with OTP + POD                | ✓     |
| POST   | `/fulfilment/shipments/{id}/deliver-override`    | Deliver without OTP (override)        | ✓     |
| POST   | `/fulfilment/shipments/{id}/delivery-failed`     | Delivery failed                       | ✓     |
| POST   | `/fulfilment/shipments/{id}/fulfil`              | Confirm final quantities (fulfil)     | ✓     |
| POST   | `/fulfilment/shipments/{id}/otp/resend`          | Send a new delivery code              | ✓     |
| POST   | `/fulfilment/shipments/{id}/out-for-delivery`    | Out for delivery (issue OTP)          | ✓     |
| GET    | `/fulfilment/shipments/{id}/pod`                 | View POD                              | ✓     |
| POST   | `/fulfilment/shipments/{id}/return-to-warehouse` | Return to warehouse                   | ✓     |
| POST   | `/fulfilment/shipments/{id}/settle`              | Settle now (prepaid reconciliation)   | ✓     |

### Dispatch & trips — W3.08, dispatch layer

| Method | Path                                                  | What                                         | Panel |
| ------ | ----------------------------------------------------- | -------------------------------------------- | ----- |
| GET    | `/dispatch/carriers`                                  | Carriers                                     | ✓     |
| POST   | `/dispatch/carriers`                                  | Create carrier                               | ✓     |
| PATCH  | `/dispatch/carriers/{id}`                             | Update carrier                               | ✓     |
| GET    | `/dispatch/drivers`                                   | Drivers                                      | ✓     |
| POST   | `/dispatch/drivers`                                   | Create driver                                | ✓     |
| PATCH  | `/dispatch/drivers/{id}`                              | Update driver                                | ✓     |
| GET    | `/dispatch/routes`                                    | Route master                                 | ✓     |
| POST   | `/dispatch/routes`                                    | Create route                                 | ✓     |
| PATCH  | `/dispatch/routes/{id}`                               | Update route                                 | ✓     |
| GET    | `/dispatch/trips`                                     | Trips                                        | ✓     |
| POST   | `/dispatch/trips`                                     | Plan a trip                                  | ✓     |
| GET    | `/dispatch/trips/{id}`                                | Trip detail                                  | ✓     |
| POST   | `/dispatch/trips/{id}/cancel`                         | Cancel trip (before departure)               | ✓     |
| POST   | `/dispatch/trips/{id}/complete`                       | Complete trip                                | ✓     |
| POST   | `/dispatch/trips/{id}/depart`                         | Depart (gate-out)                            | ✓     |
| POST   | `/dispatch/trips/{id}/loading`                        | Gate-in / loading progress                   | ✓     |
| POST   | `/dispatch/trips/{id}/pings`                          | Update tracking (ping)                       | ✓     |
| POST   | `/dispatch/trips/{id}/reassign`                       | Reassign vehicle / driver                    | ✓     |
| GET    | `/dispatch/trips/{id}/route`                          | Trip route (stops + breadcrumb)              | ✓     |
| POST   | `/dispatch/trips/{id}/shipments`                      | Add shipments to a trip                      | ✓     |
| DELETE | `/dispatch/trips/{id}/shipments/{shipmentId}`         | Remove a shipment from a trip                | ✓     |
| GET    | `/dispatch/trips/{id}/tracking`                       | Trip live tracking                           | ✓     |
| GET    | `/dispatch/trips/{id}/weighbridge`                    | Weighbridge slip                             | ✓     |
| POST   | `/dispatch/trips/{id}/weighbridge`                    | Record weighbridge (manual)                  | ✓     |
| GET    | `/dispatch/vehicles`                                  | Vehicles                                     | ✓     |
| POST   | `/dispatch/vehicles`                                  | Create vehicle                               | ✓     |
| PATCH  | `/dispatch/vehicles/{id}`                             | Update vehicle                               | ✓     |
| GET    | `/dispatch/weighbridge/recent`                        | Weighbridge recent                           | ✓     |
| GET    | `/fulfilment/dispatched`                              | Dispatched orders (W3.08 list)               | ✓     |
| GET    | `/fulfilment/shipments/{shipmentId}/dispatch-info`    | Dispatched order: dispatch info + route path | ✓     |
| GET    | `/fulfilment/shipments/{shipmentId}/dispatch-summary` | Dispatched order: top strip                  | ✓     |
| GET    | `/fulfilment/shipments/{shipmentId}/tracking`         | Dispatched order: live tracking              | ✓     |
| GET    | `/fulfilment/shipments/{shipmentId}/vehicle`          | Dispatched order: partner & vehicle          | ✓     |

### Bulk & direct-to-farm — W3.19

| Method | Path                      | What                               | Panel |
| ------ | ------------------------- | ---------------------------------- | ----- |
| GET    | `/bulk/bays`              | Heavy bay utilisation              | ✓     |
| GET    | `/bulk/corridors`         | Corridor map                       | ✓     |
| GET    | `/bulk/kpis`              | Bulk KPIs + tabs                   | ✓     |
| GET    | `/bulk/orders`            | Bulk / direct-to-farm consignments | ✓     |
| GET    | `/bulk/orders/export.csv` | Export bulk manifest (CSV)         | ✓     |

### Routing rules — W3.12

| Method | Path                               | What                                                          | Panel      |
| ------ | ---------------------------------- | ------------------------------------------------------------- | ---------- |
| GET    | `/routing/audit`                   | Audit Logs tab                                                | ✓          |
| GET    | `/routing/condition-catalog`       | Condition builder options                                     | ✓          |
| GET    | `/routing/fallback`                | Fallback Rules tab / W3.04 fallback policy                    | ✓          |
| PUT    | `/routing/fallback`                | Save the fallback policy                                      | admin only |
| GET    | `/routing/history`                 | Rule History tab                                              | ✓          |
| GET    | `/routing/node-load`               | Node Load Factor                                              | ✓          |
| POST   | `/routing/republish`               | Re-publish the routing snapshot                               | admin only |
| GET    | `/routing/rules`                   | Rule table (priority order)                                   | ✓          |
| POST   | `/routing/rules`                   | Add a rule                                                    | admin only |
| DELETE | `/routing/rules/{id}`              | Delete a rule (soft; history kept)                            | admin only |
| GET    | `/routing/rules/{id}`              | One rule                                                      | ✓          |
| PATCH  | `/routing/rules/{id}`              | Edit a rule (also publish / unpublish a draft, move priority) | admin only |
| POST   | `/routing/rules/{id}/disable`      | Disable a rule (toggle off)                                   | admin only |
| POST   | `/routing/rules/{id}/duplicate`    | Duplicate a rule (row ⋮)                                      | admin only |
| POST   | `/routing/rules/{id}/enable`       | Enable a rule (toggle on)                                     | admin only |
| GET    | `/routing/rules/{id}/history`      | Rule history (row ⋮)                                          | ✓          |
| GET    | `/routing/rules/export.csv`        | Export rules (CSV)                                            | ✓          |
| PUT    | `/routing/rules/order`             | Drag reorder                                                  | admin only |
| POST   | `/routing/simulate`                | Rule Simulation (decision tree)                               | ✓          |
| POST   | `/routing/simulate-matrix`         | Test Matrix                                                   | ✓          |
| GET    | `/routing/summary`                 | Header counts (active, inactive, draft, routed %)             | ✓          |
| PUT    | `/routing/throttles/{warehouseId}` | Adjust throttle of a node                                     | admin only |

### Available-to-promise — W3.13

| Method | Path                     | What                                                 | Panel      |
| ------ | ------------------------ | ---------------------------------------------------- | ---------- |
| GET    | `/atp/categories`        | Category tabs with SKU counts                        | ✓          |
| GET    | `/atp/items`             | ATP table                                            | ✓          |
| GET    | `/atp/items/export.csv`  | Export ATP (CSV)                                     | ✓          |
| GET    | `/atp/kpis`              | 6 KPI cards (+ availability rate)                    | ✓          |
| GET    | `/atp/node-distribution` | Node distribution + transfer pipeline                | ✓          |
| GET    | `/atp/settings`          | Formula, health bands, buffer floor, cart-hold lease | ✓          |
| PUT    | `/atp/settings`          | Save ATP settings                                    | admin only |
| POST   | `/atp/sync`              | Sync Now (re-send storefront availability)           | ✓          |

### Split, partial & backorder — W3.14

| Method | Path                                          | What                                                      | Panel |
| ------ | --------------------------------------------- | --------------------------------------------------------- | ----- |
| GET    | `/fulfilment/backorders`                      | Backorder queue                                           | ✓     |
| PATCH  | `/fulfilment/backorders/{id}`                 | Change promise date / note                                | ✓     |
| POST   | `/fulfilment/backorders/{id}/cancel`          | Cancel a backorder (refund)                               | ✓     |
| GET    | `/fulfilment/dispatch-slots`                  | Dispatch slots of a node                                  | ✓     |
| POST   | `/fulfilment/orders/{orderId}/partial`        | Partial fulfilment                                        | ✓     |
| POST   | `/fulfilment/orders/{orderId}/reroute`        | Cancel & re-route the whole order                         | ✓     |
| POST   | `/fulfilment/orders/{orderId}/split`          | Save & Execute the split                                  | ✓     |
| GET    | `/fulfilment/orders/{orderId}/split-context`  | Order header, shortage banner, node fit                   | ✓     |
| GET    | `/fulfilment/orders/{orderId}/split-map`      | Corridors map                                             | ✓     |
| POST   | `/fulfilment/orders/{orderId}/split-preview`  | Plan summary, freight policy, customer notice, SOP checks | ✓     |
| GET    | `/fulfilment/orders/{orderId}/split-proposal` | Proposed legs for a strategy                              | ✓     |

### Order hold & edit — W3.15

| Method | Path                                            | What                                   | Panel |
| ------ | ----------------------------------------------- | -------------------------------------- | ----- |
| POST   | `/fulfilment/orders/{orderId}/amendments`       | Save & update order changes            | ✓     |
| POST   | `/fulfilment/orders/{orderId}/amendments/quote` | Amendment quote (what a save would do) | ✓     |
| GET    | `/fulfilment/shipments/{id}/manifest`           | Shipment manifest                      | ✓     |

### Compliance check — W3.16

| Method | Path                                               | What                                                 | Panel      |
| ------ | -------------------------------------------------- | ---------------------------------------------------- | ---------- |
| GET    | `/compliance/audit/export.csv`                     | Export compliance audit log (CSV)                    | ✓          |
| GET    | `/compliance/cases`                                | Compliance cases                                     | ✓          |
| GET    | `/compliance/cases/{id}`                           | Case detail (checklist, inspector, notes, documents) | ✓          |
| POST   | `/compliance/cases/{id}/checks/{checkId}/decision` | Verify / reject one check                            | ✓          |
| POST   | `/compliance/cases/{id}/checks/{checkId}/request`  | Request a document from the customer                 | ✓          |
| POST   | `/compliance/cases/{id}/decision`                  | Approve & release / Hold / Reject                    | ✓          |
| POST   | `/compliance/cases/{id}/documents`                 | Attach a document to a check                         | ✓          |
| GET    | `/compliance/cases/{id}/evidence`                  | Case evidence                                        | ✓          |
| POST   | `/compliance/cases/{id}/evidence`                  | Add extra evidence (scan slip, declaration)          | ✓          |
| PUT    | `/compliance/cases/{id}/inspector`                 | Assign inspector                                     | ✓          |
| POST   | `/compliance/cases/{id}/notes`                     | Add a note                                           | ✓          |
| GET    | `/compliance/cases/{id}/restricted-ledger`         | Restricted drug ledger                               | ✓          |
| POST   | `/compliance/cases/{id}/waiver`                    | Waive checks (Form 19)                               | ✓          |
| GET    | `/compliance/inspectors`                           | Inspectors                                           | ✓          |
| PUT    | `/compliance/inspectors/{userId}`                  | Save an inspector                                    | admin only |
| GET    | `/compliance/kpis`                                 | Compliance tab counts + KPI chips                    | ✓          |
| GET    | `/compliance/registry`                             | Regulatory registry                                  | ✓          |
| PUT    | `/compliance/registry/{key}`                       | Save a registry rule                                 | admin only |

### Payments (prepaid) — W3.18

| Method | Path                                | What                                   | Panel |
| ------ | ----------------------------------- | -------------------------------------- | ----- |
| GET    | `/payments-view/customers/{userId}` | Customer panel                         | ✓     |
| GET    | `/payments-view/kpis`               | KPI cards                              | ✓     |
| GET    | `/payments-view/orders`             | Payment ledger                         | ✓     |
| GET    | `/payments-view/orders/export.csv`  | Export ledger (CSV)                    | ✓     |
| GET    | `/payments-view/sla`                | Reconciliation SLA (payment clearance) | ✓     |

### Driver (3PL link)

| Method | Path                                                       | What                                  |
| ------ | ---------------------------------------------------------- | ------------------------------------- |
| GET    | `/v1/driver/trips/{token}`                                 | Driver: trip stops and drops          |
| POST   | `/v1/driver/trips/{token}/pings`                           | Driver: send position                 |
| POST   | `/v1/driver/trips/{token}/shipments/{id}/deliver`          | Driver: deliver with the customer OTP |
| POST   | `/v1/driver/trips/{token}/shipments/{id}/delivery-failed`  | Driver: delivery failed               |
| POST   | `/v1/driver/trips/{token}/shipments/{id}/out-for-delivery` | Driver: out for delivery              |

### Customer shipments

| Method | Path            | What         |
| ------ | --------------- | ------------ |
| GET    | `/v1/shipments` | My shipments |

### Not built (modules flags)

- W3.17 Scheduled & repeat orders, W3.18 credit, W3.19 "Create bulk order": later phase (prepaid only today; `modules.credit=false`).
- W3.15 quantity increase: needs a balance payment (`modules.balancePayment=false`; place an add-on order).
- Driver-link SMS (`modules.sms=false`, the link is returned to the dispatcher), state portal, OCR, RFID / Fastag, Shopify.
- Per-leg planned trips for a split: legs return a dispatch slot + fleet suggestion; trips are created with `POST /dispatch/trips`.

## D-62 · Gate & Weighbridge (W5)

Generated from the Swagger spec (2026-11-25). Panel prefix `/v1/wms` (scoped to the caller's warehouses);
the same handlers answer on `/v1/admin/wms` (GLOBAL grants). Setup routes live under
`/v1/admin/warehouses/:id`. Every write accepts `Idempotency-Key`; cached dashboard reads return an
`ETag` (send `If-None-Match` → 304). Decision record: `docs/decisions.md` D-62.

**Flow:** ASN (W5.12) → dock appointment (W5.11) → inbound shipment `INB` (W5.02–W5.04) → gate entry `GE`

- gross (W5.05) → documents (W5.06) → approve → inward pass `GPI` (W5.07) → handover / GP-IN scan →
  CN receipts (`POST /stock/receipts {gateEntryId, finalForGate}`) or manual unloaded → tare + reconciliation
  (W5.09 / W5.10) → outward pass `GPO` → exit. Side paths: block / unblock, turn-away (before unloading) with
  exit check, HELD (breach / no declared weight) → accept / reweigh / debit note, manual override (maker ≠
  checker), visitors / outward material / security checks (W5.13).

**Screen → calls (each widget its own call, parallel):**

| Screen                           | Calls                                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| W5.01 Gate dashboard             | `GET /gate/summary` · `/gate/status-mix` · `/gate/activity` · `/gate/shipments?tab=…` · `/gate/shipments/counts` (+ `/gate/lookups`, `/gate/bays` for the filter modal)                                |
| W5.01a Empty state               | `GET /gate/summary` → `emptyState` (today's entries, total exit, in progress, scheduled today)                                                                                                         |
| W5.02–W5.04 Create shipment      | `GET /gate/lookups`, `/vendors`, `/gate/purchase-orders`, `/gate/products`, `POST /v1/upload?purpose=gate_document` → `POST /gate/shipments/preview` → `POST /gate/shipments`                          |
| W5.05 / 05a Gate entry           | `GET /gate/arrivals`, `/gate/scales`, `/gate/bays` → `POST /gate/entries` (optional `gross`)                                                                                                           |
| W5.06 / 06a–d Documents          | `GET /gate/entries/:id`, `/gate/entries/:id/documents`, `/gate/documents/:docId/preview` → `POST /gate/documents/:docId/verify`, `/gate/entries/:id/approve` or `/block` (`/unblock`, `/turn-away`)    |
| W5.07 / 07a / 07b Gate pass      | `GET /gate/entries/:id/passes`, `/gate/passes/:passNo/pdf` → `POST /gate/passes/scan` or `/gate/entries/:id/handover` → `/unloaded`, `GET /gate/entries/:id/receipts`                                  |
| W5.08 Entry details              | `GET /gate/entries/:id` · `/gate/shipments/:id/lines` · `/gate/entries/:id/documents` · `/gate/entries/:id/timeline` (live route → NOT_AVAILABLE)                                                      |
| W5.09 / 09a–d Exit & tare        | `GET /gate/weighbridge/lookup` → `POST /gate/entries/:id/weighments {kind: TARE}` → `GET /gate/entries/:id/reconciliation` → `POST /outward-pass` → `POST /exit` (`GET /weighment-slip.pdf`)           |
| W5.10 / 10a–c Weighbridge        | `GET /gate/entries/:id/weighments`, `/reconciliation`, `/gate/scales` → `POST /weighments`, `/hold`, `/hold/resolve`, `/gate/weighments/:id/override` → `/review` (`GET /gate/approvals`)              |
| W5.11 / 11a Dock slots           | `GET /gate/appointments/summary` · `/slots` · `/gate/appointments` · `/bays` → `POST /gate/appointments`, `PATCH /:id`, `POST /:id/confirm`, `/:id/cancel`                                             |
| W5.12 / 12a Vendor ASN           | `GET /gate/asns/summary` · `/gate/asns` · `/gate/asns/:id` → `POST /gate/asns`, `/:id/match`, `/:id/convert`                                                                                           |
| W5.13 / 13a–c Visitor & security | `GET /gate/security/summary` · `/gate/visitors` · `/gate/outward-materials` · `/gate/security-checks` → `POST` visitor / outward / check, `/check-in`, `/check-out`, `/authorize`, `/exit`, `/resolve` |
| Setup                            | `/v1/admin/warehouses/:id/weigh-scales` (CRUD), `/gate-settings` (GET / PUT)                                                                                                                           |

**All operations (87):**

| Area                               | Route                                                  | Summary                                                                 | Permission       |
| ---------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------- | ---------------- |
| Admin Warehouses · Gate setup      | `DELETE /admin/warehouses/{id}/weigh-scales/{scaleId}` | Delete an unused scale                                                  | `gate.configure` |
| Admin Warehouses · Gate setup      | `GET /admin/warehouses/{id}/gate-settings`             | Gate settings (effective values)                                        | `gate.view`      |
| Admin Warehouses · Gate setup      | `GET /admin/warehouses/{id}/weigh-scales`              | Weighbridge scales of a warehouse                                       | `gate.view`      |
| Admin Warehouses · Gate setup      | `PATCH /admin/warehouses/{id}/weigh-scales/{scaleId}`  | Edit a scale (calibration, status)                                      | `gate.configure` |
| Admin Warehouses · Gate setup      | `POST /admin/warehouses/{id}/weigh-scales`             | Add a weighbridge scale                                                 | `gate.configure` |
| Admin Warehouses · Gate setup      | `PUT /admin/warehouses/{id}/gate-settings`             | Override gate settings for this warehouse                               | `gate.configure` |
| Gate · Dashboard & shipments       | `DELETE /gate/shipments/{id}/documents/{docId}`        | Remove an unverified document                                           | `gate.operate`   |
| Gate · Dashboard & shipments       | `GET /gate/activity`                                   | W5.01 Recent activity (gate in / out, weighed, blocked)                 | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/bays`                                       | Inbound bays (unloading doors) and status now                           | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/documents/{docId}/preview`                  | W5.06a Document preview (5-minute signed URL)                           | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/lookups`                                    | Gate lookups (types, purposes, documents, reasons, tolerance)           | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/products`                                   | Product search for shipment lines (name / SKU, pack, weight)            | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/purchase-orders`                            | Open purchase orders (approved procurement requests) with remaining qty | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/shipments/counts`                           | W5.01 Tab badges (All / Expected / Arrived / In progress / Blocked)     | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/shipments/{id}/lines`                       | Products manifest of a shipment                                         | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/shipments/{id}`                             | Inbound shipment (review / view)                                        | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/shipments`                                  | W5.01 Inbound shipments table (tabs, search, bay, dates)                | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/status-mix`                                 | W5.01 Vehicle Entry Status donut                                        | `gate.view`      |
| Gate · Dashboard & shipments       | `GET /gate/summary`                                    | W5.01 KPI cards + empty-state cards                                     | `gate.view`      |
| Gate · Dashboard & shipments       | `PATCH /gate/shipments/{id}`                           | Edit an expected shipment                                               | `gate.operate`   |
| Gate · Dashboard & shipments       | `POST /gate/shipments/preview`                         | W5.02–W5.04 Wizard preview (no write)                                   | `gate.operate`   |
| Gate · Dashboard & shipments       | `POST /gate/shipments/{id}/cancel`                     | Cancel an expected shipment (soft delete)                               | `gate.operate`   |
| Gate · Dashboard & shipments       | `POST /gate/shipments/{id}/documents`                  | Attach a document (upload receipt and/or reference)                     | `gate.operate`   |
| Gate · Dashboard & shipments       | `POST /gate/shipments`                                 | W5.04 Save inbound shipment                                             | `gate.operate`   |
| Gate · Dock appointments & ASN     | `GET /gate/appointments/bays`                          | W5.11 Bay cards                                                         | `gate.view`      |
| Gate · Dock appointments & ASN     | `GET /gate/appointments/slots`                         | W5.11 Time-slot strip of a day                                          | `gate.view`      |
| Gate · Dock appointments & ASN     | `GET /gate/appointments/summary`                       | W5.11 KPI cards (slots, booked, available, delayed)                     | `gate.view`      |
| Gate · Dock appointments & ASN     | `GET /gate/appointments/{id}`                          | One dock appointment                                                    | `gate.view`      |
| Gate · Dock appointments & ASN     | `GET /gate/appointments`                               | W5.11 Booked vendor appointments                                        | `gate.view`      |
| Gate · Dock appointments & ASN     | `GET /gate/asns/summary`                               | W5.12 ASN KPI cards                                                     | `gate.view`      |
| Gate · Dock appointments & ASN     | `GET /gate/asns/{id}`                                  | W5.12 ASN detail card                                                   | `gate.view`      |
| Gate · Dock appointments & ASN     | `GET /gate/asns`                                       | W5.12 Incoming advance shipping notices                                 | `gate.view`      |
| Gate · Dock appointments & ASN     | `PATCH /gate/appointments/{id}`                        | Reschedule a dock appointment                                           | `gate.operate`   |
| Gate · Dock appointments & ASN     | `POST /gate/appointments/{id}/cancel`                  | Cancel a dock appointment                                               | `gate.operate`   |
| Gate · Dock appointments & ASN     | `POST /gate/appointments/{id}/confirm`                 | Mark an appointment confirmed by the vendor                             | `gate.operate`   |
| Gate · Dock appointments & ASN     | `POST /gate/appointments`                              | W5.11a Book a dock appointment                                          | `gate.operate`   |
| Gate · Dock appointments & ASN     | `POST /gate/asns/{id}/convert`                         | Create shipment from ASN (all or some lines)                            | `gate.operate`   |
| Gate · Dock appointments & ASN     | `POST /gate/asns/{id}/match`                           | W5.12a Match ASN to purchase order                                      | `gate.operate`   |
| Gate · Dock appointments & ASN     | `POST /gate/asns`                                      | Record a vendor ASN                                                     | `gate.operate`   |
| Gate · Entries, documents & passes | `GET /gate/arrivals`                                   | W5.05 Expected arrivals (shipment dropdown, prefilled)                  | `gate.view`      |
| Gate · Entries, documents & passes | `GET /gate/entries/{id}/documents`                     | W5.06 Document checklist + KPI cards + clearance hint                   | `gate.view`      |
| Gate · Entries, documents & passes | `GET /gate/entries/{id}/passes`                        | W5.07 Gate passes + QR + handover chips                                 | `gate.view`      |
| Gate · Entries, documents & passes | `GET /gate/entries/{id}/receipts`                      | Goods receipts (CN) linked to the entry                                 | `gate.view`      |
| Gate · Entries, documents & passes | `GET /gate/entries/{id}/timeline`                      | W5.08 Timeline (gate events)                                            | `gate.view`      |
| Gate · Entries, documents & passes | `GET /gate/entries/{id}`                               | Gate entry details (W5.05 / W5.08)                                      | `gate.view`      |
| Gate · Entries, documents & passes | `GET /gate/entries`                                    | Entries unloaded without a goods receipt (W6 follow-up)                 | `gate.view`      |
| Gate · Entries, documents & passes | `GET /gate/passes/{passNo}/pdf`                        | W5.07a Gate pass PDF (print / download)                                 | `gate.view`      |
| Gate · Entries, documents & passes | `PATCH /gate/entries/{id}`                             | Correct vehicle / driver / bay before approval                          | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/documents/{docId}/verify`                  | Verify / reject / exempt a document                                     | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/entries/{id}/approve`                      | W5.06b Approve entry → inward gate pass                                 | `gate.approve`   |
| Gate · Entries, documents & passes | `POST /gate/entries/{id}/block`                        | W5.06c Block gate entry                                                 | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/entries/{id}/cancel`                       | Cancel a gate entry created by mistake (ARRIVED only)                   | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/entries/{id}/handover`                     | W5.07 Proceed to receiving (handover)                                   | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/entries/{id}/turn-away`                    | Turn the truck away (before unloading)                                  | `gate.approve`   |
| Gate · Entries, documents & passes | `POST /gate/entries/{id}/unblock`                      | Unblock (resume where it paused)                                        | `gate.approve`   |
| Gate · Entries, documents & passes | `POST /gate/entries/{id}/unloaded`                     | W5.07b Unloading complete (manual)                                      | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/entries`                                   | W5.05 Gate entry (+ optional gross weight)                              | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/passes/scan`                               | Scan a gate pass QR (receiving desk / exit gate)                        | `gate.operate`   |
| Gate · Entries, documents & passes | `POST /gate/passes/{passNo}/reissue`                   | Reissue a gate pass (expired / damaged)                                 | `gate.approve`   |
| Gate · Visitors & security         | `GET /gate/outward-materials`                          | W5.13 Outward material register                                         | `gate.view`      |
| Gate · Visitors & security         | `GET /gate/security-checks`                            | W5.13 Recent security checks                                            | `gate.view`      |
| Gate · Visitors & security         | `GET /gate/security/summary`                           | W5.13 KPI cards                                                         | `gate.view`      |
| Gate · Visitors & security         | `GET /gate/visitors/{id}`                              | One visitor                                                             | `gate.view`      |
| Gate · Visitors & security         | `GET /gate/visitors`                                   | W5.13 Visitor and contractor register                                   | `gate.view`      |
| Gate · Visitors & security         | `POST /gate/outward-materials/{id}/authorize`          | Authorize / reject outward material                                     | `gate.approve`   |
| Gate · Visitors & security         | `POST /gate/outward-materials/{id}/exit`               | Outward material leaves                                                 | `gate.security`  |
| Gate · Visitors & security         | `POST /gate/outward-materials/{id}/reject`             | Authorize / reject outward material                                     | `gate.approve`   |
| Gate · Visitors & security         | `POST /gate/outward-materials`                         | W5.13b Record outward material (OM pass)                                | `gate.security`  |
| Gate · Visitors & security         | `POST /gate/security-checks/{id}/resolve`              | Resolve a security hold                                                 | `gate.approve`   |
| Gate · Visitors & security         | `POST /gate/security-checks`                           | W5.13c Save a security check                                            | `gate.security`  |
| Gate · Visitors & security         | `POST /gate/visitors/{id}/check-in`                    | Visitor check-in / check-out / deny                                     | `gate.security`  |
| Gate · Visitors & security         | `POST /gate/visitors/{id}/check-out`                   | Visitor check-in / check-out / deny                                     | `gate.security`  |
| Gate · Visitors & security         | `POST /gate/visitors/{id}/deny`                        | Visitor check-in / check-out / deny                                     | `gate.security`  |
| Gate · Visitors & security         | `POST /gate/visitors`                                  | W5.13a Record visitor entry                                             | `gate.security`  |
| Gate · Weighbridge                 | `GET /gate/approvals`                                  | Supervisor inbox (overrides, holds, security holds)                     | `gate.view`      |
| Gate · Weighbridge                 | `GET /gate/entries/{id}/reconciliation`                | W5.09b / W5.10 Net weight reconciliation + tolerance                    | `gate.view`      |
| Gate · Weighbridge                 | `GET /gate/entries/{id}/weighment-slip.pdf`            | Weighment slip PDF                                                      | `gate.view`      |
| Gate · Weighbridge                 | `GET /gate/entries/{id}/weighments`                    | W5.09 / W5.10 Weighments (gross, tare, KPI row, history)                | `gate.view`      |
| Gate · Weighbridge                 | `GET /gate/scales`                                     | Weighbridge scales (calibration, method, last weighed)                  | `gate.view`      |
| Gate · Weighbridge                 | `GET /gate/weighbridge/lookup`                         | W5.09 Find the active entry of a vehicle + next reading                 | `gate.view`      |
| Gate · Weighbridge                 | `POST /gate/entries/{id}/exit`                         | W5.09d Confirm exit                                                     | `gate.operate`   |
| Gate · Weighbridge                 | `POST /gate/entries/{id}/hold/resolve`                 | Resolve a hold (accept / reweigh / debit note)                          | `gate.approve`   |
| Gate · Weighbridge                 | `POST /gate/entries/{id}/hold`                         | W5.10b Record a weight hold                                             | `gate.operate`   |
| Gate · Weighbridge                 | `POST /gate/entries/{id}/outward-pass`                 | W5.09c Issue the outward gate pass                                      | `gate.operate`   |
| Gate · Weighbridge                 | `POST /gate/entries/{id}/weighments`                   | Capture a reading (gross / tare / exit check)                           | `gate.operate`   |
| Gate · Weighbridge                 | `POST /gate/weighments/{id}/override`                  | W5.10c Manual weighment override (save for review)                      | `gate.operate`   |
| Gate · Weighbridge                 | `POST /gate/weighments/{id}/review`                    | Approve / reject a manual weighment                                     | `gate.approve`   |

## D-74 · Warehouse Figma v2 (186 screens) — W1, W6, W7, W8, W13 + field changes

Built 2026-12-08 / 09 (Phases 0–7). Decision record: `docs/decisions.md` D-74. Panel prefix `/v1/wms`
(scoped); the same handlers answer on `/v1/admin/wms` (GLOBAL grants). Every create / confirm / submit
takes `Idempotency-Key`; editable documents take `expectedVersion`; dashboards return an `ETag`
(`If-None-Match` → 304; no ETag while Redis is down). History lists and exports need `from` + `to`
(≤ 92 days).

**Inbound flow (decision 1, CN at unload, GRN later):** ASN → gate entry → handover creates `RCV` →
challan → count (standard or blind) → **confirm = one CN per PO** (accepted → QC_HOLD, `pendingGrnQty`;
damaged → QUARANTINED, `rejectedUnpostedQty`) → inspection `QC-` (per-line hold) → variances `VAR-`
(matrix approval, maker ≠ checker) → **GRN per CN** (accounting post; PO line `acceptedQty`) → labels
`LBL-` / print `PRJ-` / scan verify → put-away `PA-` (scan → suggest → allocate → verify bin → confirm)
→ quality release → AVAILABLE. Rejected stock leaves by disposal (WRITE_OFF, matrix-approved).
Release before the GRN → 409 `GRN_PENDING`.

**Stock value (decision 2):** qty × selling price, else MRP (`basis: SELLING | MRP | MIXED`). The price
comes from `pricing.price_changed.v1` (product-service, D-83).

**PO (decision 3):** an approved PROCUREMENT restock request is the PO (`poNo` PO-YYMM-NNNN, `po.pdf`,
line `unitPrice` / GST, `close`).

**Approvals (decision 4):** `/v1/admin/wms/approval-rules` matrix (STOCK_ADJUSTMENT, RECEIVING_VARIANCE,
DEBIT_NOTE, RESTOCK, WRITE_OFF → GLOBAL admin key per tier). Adjustments are never auto-applied.

### New routes (generated from the Swagger spec, 2026-12-09)

| Area                               | Route                                             | Screen / summary                                                               | Permission                    |
| ---------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------- |
| Admin Warehouse Put-away Strategy  | `GET /v1/admin/warehouses/{id}/putaway-strategy`  | Put-away strategy                                                              | `warehouse.view`              |
| Admin Warehouse Put-away Strategy  | `PUT /v1/admin/warehouses/{id}/putaway-strategy`  | Save the put-away strategy                                                     | `warehouse.configure`         |
| Alerts                             | `GET /alerts/counts`                              | Alert tab badges                                                               | `inventory.view`              |
| Alerts                             | `GET /alerts/export.csv`                          | Export alerts (CSV)                                                            | `inventory.view`              |
| Alerts                             | `GET /alerts`                                     | Alerts (01.09)                                                                 | `inventory.view`              |
| Alerts                             | `POST /alerts/{id}/acknowledge`                   | Acknowledge an alert                                                           | `inventory.exception_raise`   |
| Cycle count                        | `GET /counts/freeze-preview`                      | Freeze preview (03.34)                                                         | `inventory.view`              |
| Cycle count                        | `GET /counts/kpis`                                | Cycle count KPIs (03.12)                                                       | `inventory.view`              |
| Cycle count                        | `GET /counts/schedules`                           | Count schedules (03.32)                                                        | `inventory.view`              |
| Cycle count                        | `GET /counts/settings`                            | Count settings                                                                 | `inventory.view`              |
| Cycle count                        | `GET /counts/{id}/lines`                          | Count lines (03.36 / 03.43)                                                    | `inventory.view`              |
| Cycle count                        | `GET /counts/{id}/variance`                       | Variance review (03.45)                                                        | `inventory.view`              |
| Cycle count                        | `GET /counts/{id}`                                | Count detail                                                                   | `inventory.view`              |
| Cycle count                        | `GET /counts`                                     | Cycle counts (03.12)                                                           | `inventory.view`              |
| Cycle count                        | `POST /counts/schedules`                          | Create a schedule (03.33)                                                      | `counts.manage`               |
| Cycle count                        | `POST /counts/{id}/assign`                        | Assign a counter (03.42)                                                       | `counts.manage`               |
| Cycle count                        | `POST /counts/{id}/cancel`                        | Cancel a count                                                                 | `counts.manage`               |
| Cycle count                        | `POST /counts/{id}/freeze`                        | Freeze the bins and snapshot (03.35)                                           | `counts.manage`               |
| Cycle count                        | `POST /counts/{id}/recount`                       | Request a recount (03.46)                                                      | `counts.manage`               |
| Cycle count                        | `POST /counts/{id}/recounts/{rcId}/submit`        | Submit a recount (03.47 / 03.48)                                               | `counts.count`                |
| Cycle count                        | `POST /counts/{id}/submit`                        | Submit the count (03.37 / 03.44)                                               | `counts.count`                |
| Cycle count                        | `POST /counts/{id}/unfreeze`                      | Unfreeze the bins (manual)                                                     | `counts.manage`               |
| Cycle count                        | `POST /counts`                                    | Create a count (03.40 / 03.41)                                                 | `counts.manage`               |
| Cycle count                        | `PUT /counts/schedules/{id}`                      | Edit a schedule                                                                | `counts.manage`               |
| Cycle count                        | `PUT /counts/settings`                            | Update count settings                                                          | `inventory.configure`         |
| Cycle count                        | `PUT /counts/{id}/progress`                       | Save counted quantities (draft)                                                | `counts.count`                |
| Dashboard                          | `GET /dashboard/actions`                          | Action counts (01.01)                                                          | `inventory.view`              |
| Dashboard                          | `GET /dashboard/category-movement`                | Stock movement by category (01.01)                                             | `inventory.view`              |
| Dashboard                          | `GET /dashboard/kpis`                             | Dashboard KPI row (01.01 / 01.07 / 01.12 / 01.14 / 03.50)                      | `inventory.view`              |
| Dashboard                          | `GET /dashboard/movement-trend`                   | Inbound vs outbound + on hand per day (01.02 / 01.07 / 01.13 / 03.50)          | `inventory.view`              |
| Dashboard                          | `GET /dashboard/ops-cards`                        | Ops cards (01.07 / 01.14)                                                      | `inventory.view`              |
| Dashboard                          | `GET /dashboard/sla/breaches`                     | SLA breaches (01.08)                                                           | `inventory.view`              |
| Dashboard                          | `GET /dashboard/sla/targets`                      | SLA targets                                                                    | `inventory.view`              |
| Dashboard                          | `GET /dashboard/sla`                              | SLA metrics (01.08)                                                            | `inventory.view`              |
| Dashboard                          | `GET /dashboard/today-activity`                   | Today's activity (01.14)                                                       | `inventory.view`              |
| Dashboard                          | `GET /dashboard/top-movers`                       | Top movers (01.12 / 01.13)                                                     | `inventory.view`              |
| Dashboard                          | `GET /dashboard/velocity`                         | Stock velocity + ABC (01.01)                                                   | `inventory.view`              |
| Dashboard                          | `PUT /dashboard/sla/targets`                      | Update SLA targets                                                             | `inventory.configure`         |
| Fulfilment floor                   | `GET /fulfilment/orders/export.csv`               | D-74 01.10 Export orders CSV (processing filters)                              | `fulfilment.view`             |
| Gate · Dock appointments & ASN     | `GET /gate/asns/{id}/documents`                   | D-74 W5.02 ASN documents                                                       | `gate.view`                   |
| Gate · Dock appointments & ASN     | `POST /gate/asns/{id}/documents`                  | D-74 W5.02 Attach a document to an ASN                                         | `gate.operate`                |
| Gate · Dock appointments & ASN     | `POST /gate/asns/{id}/link-shipment`              | D-74 W5.12a Link the ASN to an existing shipment                               | `gate.operate`                |
| Gate · Dock appointments & ASN     | `POST /gate/asns/{id}/request-document`           | D-74 W5.02 Request a document from the vendor                                  | `gate.operate`                |
| Gate · Entries, documents & passes | `GET /gate/entries/live`                          | D-74 W5.05a Live vehicle register (at gate / weighbridge / blocked)            | `gate.view`                   |
| Put-away                           | `GET /floor/my-stats`                             | My shift stats (01.04)                                                         | `inventory.view`              |
| Put-away                           | `GET /floor/my-tasks`                             | My tasks today (01.04)                                                         | `inventory.view`              |
| Put-away                           | `GET /putaway/approvals/{id}`                     | Override approval                                                              | `inventory.view`              |
| Put-away                           | `GET /putaway/approvals`                          | Override approvals (02.75)                                                     | `inventory.view`              |
| Put-away                           | `GET /putaway/strategy`                           | Put-away strategy (read)                                                       | `inventory.view`              |
| Put-away                           | `GET /putaway/tasks/summary`                      | Put-away summary chips                                                         | `inventory.view`              |
| Put-away                           | `GET /putaway/tasks/{id}/bins`                    | Other compatible bins (02.73)                                                  | `inventory.receive`           |
| Put-away                           | `GET /putaway/tasks/{id}/preview`                 | Inventory effect (02.17)                                                       | `inventory.receive`           |
| Put-away                           | `GET /putaway/tasks/{id}`                         | Put-away task (02.13)                                                          | `inventory.view`              |
| Put-away                           | `GET /putaway/tasks`                              | Put-away queue (02.89 / 02.68)                                                 | `inventory.view`              |
| Put-away                           | `PATCH /putaway/tasks/{id}`                       | Assign / prioritise (02.69)                                                    | `putaway.assign`              |
| Put-away                           | `POST /putaway/approvals/{id}/approve`            | Approve an override                                                            | `putaway.approve`             |
| Put-away                           | `POST /putaway/approvals/{id}/reject`             | Reject an override                                                             | `putaway.approve`             |
| Put-away                           | `POST /putaway/tasks/{id}/allocate`               | Allocate the suggested bin                                                     | `inventory.receive`           |
| Put-away                           | `POST /putaway/tasks/{id}/approvals`              | Request an override / deviation (02.74 / 02.77)                                | `inventory.receive`           |
| Put-away                           | `POST /putaway/tasks/{id}/cancel`                 | Cancel a task                                                                  | `putaway.assign`              |
| Put-away                           | `POST /putaway/tasks/{id}/confirm`                | Confirm put-away (02.84 / 02.85 / 02.80 / 02.81)                               | `inventory.receive`           |
| Put-away                           | `POST /putaway/tasks/{id}/scan`                   | Scan items (02.14 / 02.70–02.72)                                               | `inventory.receive`           |
| Put-away                           | `POST /putaway/tasks/{id}/start`                  | Start a task                                                                   | `inventory.receive`           |
| Put-away                           | `POST /putaway/tasks/{id}/suggest`                | Suggested bin (02.15)                                                          | `inventory.receive`           |
| Put-away                           | `POST /putaway/tasks/{id}/verify-bin`             | Scan / verify the bin (02.16 / 02.76–02.79)                                    | `inventory.receive`           |
| Put-away                           | `POST /putaway/tasks`                             | Create a put-away task for a CN line                                           | `putaway.assign`              |
| QR labels                          | `GET /labels/barcode-maps`                        | Vendor barcode maps (02.65)                                                    | `inventory.view`              |
| QR labels                          | `GET /labels/consignments/{receiptId}/completion` | Label completion check (02.12)                                                 | `inventory.view`              |
| QR labels                          | `GET /labels/consignments/{receiptId}`            | CN label detail (lines, hierarchy, jobs)                                       | `inventory.view`              |
| QR labels                          | `GET /labels/jobs/{id}/manifest.csv`              | Label manifest CSV of a job                                                    | `inventory.view`              |
| QR labels                          | `GET /labels/jobs/{id}`                           | Label job (status + progress)                                                  | `inventory.view`              |
| QR labels                          | `GET /labels/print-jobs/{id}/file`                | Print file (PDF or ZPL)                                                        | `inventory.view`              |
| QR labels                          | `GET /labels/print-jobs/{id}`                     | Print job                                                                      | `inventory.view`              |
| QR labels                          | `GET /labels/print-log/export.csv`                | Print log export (CSV)                                                         | `inventory.view`              |
| QR labels                          | `GET /labels/print-log/kpis`                      | Print log KPIs                                                                 | `inventory.view`              |
| QR labels                          | `GET /labels/print-log`                           | Print log (02.64)                                                              | `inventory.view`              |
| QR labels                          | `GET /labels/print-settings`                      | Label print settings                                                           | `inventory.view`              |
| QR labels                          | `GET /labels/queue/kpis`                          | Label queue KPIs                                                               | `inventory.view`              |
| QR labels                          | `GET /labels/queue`                               | Label queue per CN (02.09 / 02.59 / 02.61)                                     | `inventory.view`              |
| QR labels                          | `GET /labels/resolve`                             | Resolve a scanned code                                                         | `inventory.view`              |
| QR labels                          | `GET /labels/{code}/history`                      | Label history (prints + scans)                                                 | `inventory.view`              |
| QR labels                          | `GET /labels/{code}`                              | Label detail (parent or unit)                                                  | `inventory.view`              |
| QR labels                          | `GET /labels`                                     | Generated labels (02.63)                                                       | `inventory.view`              |
| QR labels                          | `PATCH /labels/barcode-maps/{id}`                 | Change a vendor barcode map                                                    | `labels.manage`               |
| QR labels                          | `POST /labels/barcode-maps/{id}/retire`           | Retire a vendor barcode map                                                    | `labels.manage`               |
| QR labels                          | `POST /labels/barcode-maps`                       | Map a vendor barcode                                                           | `labels.manage`               |
| QR labels                          | `POST /labels/consignments/{receiptId}/complete`  | Complete a CN's labels                                                         | `labels.manage`               |
| QR labels                          | `POST /labels/jobs/preview`                       | Preview a label job (counts per level)                                         | `inventory.view`              |
| QR labels                          | `POST /labels/jobs/{id}/cancel`                   | Cancel a label job (before printing)                                           | `labels.manage`               |
| QR labels                          | `POST /labels/jobs/{id}/retry`                    | Retry a FAILED label job                                                       | `labels.manage`               |
| QR labels                          | `POST /labels/jobs`                               | Generate labels for a CN line (Idempotency-Key)                                | `labels.manage`               |
| QR labels                          | `POST /labels/print-jobs/{id}/progress`           | Report print progress                                                          | `labels.manage`               |
| QR labels                          | `POST /labels/print-jobs/{id}/retry`              | Retry a FAILED print job                                                       | `labels.manage`               |
| QR labels                          | `POST /labels/print-jobs`                         | Create a print job (02.11)                                                     | `labels.manage`               |
| QR labels                          | `POST /labels/reprint`                            | Reprint labels                                                                 | `labels.manage`               |
| QR labels                          | `POST /labels/scan`                               | Scan-verify a label                                                            | `labels.manage`               |
| QR labels                          | `POST /labels/{code}/relabel`                     | Relabel (02.66)                                                                | `labels.manage`               |
| QR labels                          | `POST /labels/{code}/reprint`                     | Reprint one label                                                              | `labels.manage`               |
| QR labels                          | `PUT /labels/consignments/{receiptId}/hierarchy`  | Set the label hierarchy per CN line (02.62)                                    | `labels.manage`               |
| QR labels                          | `PUT /labels/print-settings`                      | Change label print settings                                                    | `labels.manage`               |
| Receiving & GRN                    | `GET /receiving/counts`                           | Receiving tab badges                                                           | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/export.csv`                       | Receiving export (CSV)                                                         | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/overview`                         | Inbound overview (02.01 / 02.114)                                              | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/top-vendors`                      | Top suppliers by GRNs                                                          | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/vendor-scorecard/shipments`       | Scorecard shipments                                                            | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/vendor-scorecard`                 | Vendor scorecard (02.50)                                                       | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/{id}/blind`                       | Blind count: scans so far (expected hidden)                                    | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/{id}/grn.pdf`                     | GRN PDF                                                                        | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/{id}/inspection`                  | Inspection screen (CN lines, sample size, checks)                              | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/{id}/summary`                     | Receiving summary before the CN                                                | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/{id}/verification`                | GRN verification (reconciliation + prerequisites)                              | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving/{id}`                             | Receiving detail (stepper, lines, CNs, variances)                              | `inventory.view`              |
| Receiving & GRN                    | `GET /receiving`                                  | Receiving queue (tabs pending / received / variances)                          | `inventory.view`              |
| Receiving & GRN                    | `POST /receiving/{id}/blind/scans/{scanId}/void`  | Void a blind scan                                                              | `inventory.receive`           |
| Receiving & GRN                    | `POST /receiving/{id}/blind/scans`                | Blind count scan                                                               | `inventory.receive`           |
| Receiving & GRN                    | `POST /receiving/{id}/blind/submit`               | Submit the blind count                                                         | `inventory.receive`           |
| Receiving & GRN                    | `POST /receiving/{id}/confirm`                    | Confirm: one CN per PO (Idempotency-Key)                                       | `inventory.receive`           |
| Receiving & GRN                    | `POST /receiving/{id}/grn`                        | Post the GRN: one per CN (Idempotency-Key)                                     | `receiving.grn`               |
| Receiving & GRN                    | `POST /receiving/{id}/inspection/decide`          | Inspection decision per CN line (QC-)                                          | `receiving.inspect`           |
| Receiving & GRN                    | `POST /receiving/{id}/void`                       | Void / cancel a receiving                                                      | `inventory.receive`           |
| Receiving & GRN                    | `POST /receiving`                                 | Start a receiving without a gate entry                                         | `inventory.receive`           |
| Receiving & GRN                    | `PUT /receiving/{id}/challan`                     | Capture the delivery challan                                                   | `inventory.receive`           |
| Receiving & GRN                    | `PUT /receiving/{id}/inspection`                  | Save inspection checks                                                         | `receiving.inspect`           |
| Receiving & GRN                    | `PUT /receiving/{id}/lines`                       | Save the standard count (verify + variance + photos)                           | `inventory.receive`           |
| Receiving & GRN                    | `PUT /receiving/{id}/staging`                     | Set dock / staging area                                                        | `inventory.receive`           |
| Replenishment & bin transfer       | `GET /bin-transfers/{id}`                         | Bin transfer (02.113)                                                          | `inventory.view`              |
| Replenishment & bin transfer       | `GET /replenishment/tasks/{id}`                   | Replenishment task (02.104)                                                    | `inventory.view`              |
| Replenishment & bin transfer       | `GET /replenishment/tasks`                        | Replenishment tasks (02.103)                                                   | `inventory.view`              |
| Replenishment & bin transfer       | `POST /bin-transfers/{id}/cancel`                 | Cancel a bin transfer                                                          | `floor.move`                  |
| Replenishment & bin transfer       | `POST /bin-transfers/{id}/confirm`                | Confirm a bin transfer (02.108 / 02.109)                                       | `floor.move`                  |
| Replenishment & bin transfer       | `POST /bin-transfers/{id}/scan-destination`       | Bin transfer: scan destination (02.111)                                        | `floor.move`                  |
| Replenishment & bin transfer       | `POST /bin-transfers/{id}/scan-source`            | Bin transfer: scan source (02.110)                                             | `floor.move`                  |
| Replenishment & bin transfer       | `POST /bin-transfers`                             | Create a bin transfer (02.112)                                                 | `floor.move`                  |
| Replenishment & bin transfer       | `POST /replenishment/tasks/{id}/cancel`           | Cancel a replenishment                                                         | `floor.move`                  |
| Replenishment & bin transfer       | `POST /replenishment/tasks/{id}/complete`         | Complete a replenishment (02.107)                                              | `floor.move`                  |
| Replenishment & bin transfer       | `POST /replenishment/tasks/{id}/scan-destination` | Scan the destination bin (02.106)                                              | `floor.move`                  |
| Replenishment & bin transfer       | `POST /replenishment/tasks/{id}/scan-source`      | Scan the source bin (02.105)                                                   | `floor.move`                  |
| Replenishment & bin transfer       | `POST /replenishment/tasks`                       | Create a replenishment task                                                    | `floor.move`                  |
| Restock & transfers                | `GET /stock/restock-requests/{id}/po.pdf`         | PO PDF (D-74)                                                                  | `inventory.view`              |
| Stock                              | `GET /stock/accounting/kpis`                      | D-74 Physical vs accounting stock KPIs (01.01, 03.01)                          | `inventory.view`              |
| Stock                              | `GET /stock/accounting/reconciliation`            | D-74 End-of-day reconciliation (01.01)                                         | `inventory.view`              |
| Stock                              | `GET /stock/accounting/unposted`                  | D-74 Unposted receivings drill-down (GRN pending / rejected awaiting disposal) | `inventory.view`              |
| Stock                              | `GET /stock/adjustments/approval-preview`         | Approval tier preview (03.30 "Approval: Super Admin")                          | `inventory.view`              |
| Stock                              | `GET /stock/ageing`                               | D-74 03.01 Ageing & turnover buckets                                           | `inventory.view`              |
| Stock                              | `GET /stock/lookups`                              | D-74 Reason codes and status labels                                            | `inventory.view`              |
| Stock                              | `GET /stock/ownership/ageing`                     | D-74 01.05 Ownership ageing & return buckets                                   | `inventory.view`              |
| Stock                              | `GET /stock/ownership/vendors`                    | D-74 01.05 Ownership by vendor                                                 | `inventory.view`              |
| Stock                              | `GET /stock/products/export.csv`                  | D-74 03.49 Export product list CSV (same filters)                              | `inventory.view`              |
| Stock                              | `GET /stock/products/kpis`                        | D-74 03.49 Product KPIs + health donut                                         | `inventory.view`              |
| Stock                              | `GET /stock/quality/release-check`                | Release check (02.86 / 02.18)                                                  | `inventory.view`              |
| Stock                              | `GET /stock/slow-moving`                          | D-74 03.49 Slow moving SKUs                                                    | `inventory.view`              |
| Stock                              | `POST /stock/quality/review`                      | Keep on quality hold (02.86)                                                   | `quality.hold_create`         |
| Storage floor                      | `GET /storage/bins/{binId}/capacity`              | Bin capacity (02.93)                                                           | `inventory.view`              |
| Storage floor                      | `GET /storage/bins/{binId}/history`               | Bin history (02.95)                                                            | `inventory.view`              |
| Storage floor                      | `GET /storage/bins/{binId}`                       | Bin details (02.92 / 02.94)                                                    | `inventory.view`              |
| Storage floor                      | `GET /storage/grid`                               | Storage grid (02.88)                                                           | `inventory.view`              |
| Storage floor                      | `PATCH /storage/bins/{binId}/capacity`            | Edit bin capacity (02.96 / 02.97)                                              | `warehouse.configure`         |
| Storage floor                      | `POST /storage/bins/{binId}/exceptions`           | Report a bin exception (02.90 / 02.91)                                         | `inventory.exception_raise`   |
| Variances & debit notes            | `GET /receiving/debit-notes/{id}/pdf`             | Debit note PDF                                                                 | `inventory.view`              |
| Variances & debit notes            | `GET /receiving/debit-notes/{id}`                 | Debit note detail                                                              | `inventory.view`              |
| Variances & debit notes            | `GET /receiving/debit-notes`                      | Debit notes                                                                    | `inventory.view`              |
| Variances & debit notes            | `GET /receiving/disposals`                        | Disposals                                                                      | `inventory.view`              |
| Variances & debit notes            | `GET /receiving/variances/{id}`                   | Variance detail (+ approval tier preview)                                      | `inventory.view`              |
| Variances & debit notes            | `GET /receiving/variances`                        | Receiving variances                                                            | `inventory.view`              |
| Variances & debit notes            | `PATCH /receiving/debit-notes/{id}`               | Edit a draft debit note                                                        | `receiving.debit_note_manage` |
| Variances & debit notes            | `PATCH /receiving/variances/{id}`                 | Edit an open variance                                                          | `inventory.receive`           |
| Variances & debit notes            | `POST /receiving/debit-notes/{id}/cancel`         | Cancel a debit note                                                            | `receiving.debit_note_manage` |
| Variances & debit notes            | `POST /receiving/debit-notes/{id}/submit`         | Submit a debit note                                                            | `receiving.debit_note_manage` |
| Variances & debit notes            | `POST /receiving/debit-notes`                     | Create a debit note                                                            | `receiving.debit_note_manage` |
| Variances & debit notes            | `POST /receiving/variances/{id}/resolve`          | Resolve an approved variance                                                   | `inventory.receive`           |
| Variances & debit notes            | `POST /receiving/variances/{id}/submit`           | Submit a variance for approval                                                 | `inventory.receive`           |
| Variances & debit notes            | `POST /receiving/variances/{id}/vendor-response`  | Record the vendor response                                                     | `inventory.receive`           |
| Variances & debit notes            | `POST /receiving/{id}/rejected/dispose`           | Raise a disposal of rejected stock (WRITE_OFF)                                 | `inventory.receive`           |
| WMS Admin · Approval matrix        | `GET /v1/admin/wms/approval-rules`                | Approval matrix by subject                                                     | `inventory.configure`         |
| WMS Admin · Approval matrix        | `PUT /v1/admin/wms/approval-rules/{subject}`      | Replace the tiers of one subject                                               | `inventory.configure`         |
| Warehouse Portal                   | `GET /scan`                                       | Scan resolver                                                                  | `warehouse.view`              |

### Changed routes (additive unless marked)

- **Portal:** `GET /search` adds types `grn`, `po`, `asn`, `receiving`, `order` (shipment / order no),
  `vehicle` (dispatch fleet), `invoice` (order-service `GET /internal/invoices/lookup`, 150 ms, only for
  an invoice-shaped query). `GET /scan?code=` → `{kind, id, route, warehouseId}`. `GET /me` modules
  `dashboard` + `putaway` = true.
- **Stock W4:** `landing/by-category` `groupBy=category|brand` + `skuCount`; `category-matrix`
  `groupBy=brandCategory`; `products` `tab`, `levelPct`, `primaryBin`, `binCount`, `value`;
  `overview/kpis` `nearExpiryBatches`, `daysOnHand`, `sorPct`, `outrightPct`; `overview/warehouses`
  rows `physical`, `accounting`, `inToday`, `outToday`, `utilizationPct` + `meta.totals{inflow, outflow,
net}`; `overview/status-mix` `locationGroups`; `records` `levelStatus`; product KPIs `unposted`,
  `value`; product batches `bins[]`, `quality`; batch header `quality`, `uom`, `grnNo`, `unposted`;
  traceability `chain[]` (gate → RCV → inspection → CN → GRN → labels → put-away → release →
  allocate / issue); movements `refNo`, `actorName`, filter `binId`; ownership KPIs `pctOfTotal`,
  `value`, `SOR.vendorCount`; reservations `warehouse{id, name}`; reconciliation for past days reads the
  daily snapshot.
- **Fulfilment:** `dashboard/kpis` `from` / `to` + `period` block; `status-mix` `buckets` (slices kept);
  `recent-orders` `route` / `routeName`; `warehouse-performance` `otifPct`, `cycleHours`,
  `activeOrders`; `ops-status` `trucksInTransit`; `processing` rows `routeName`, `skuCount`, `totalKg`,
  `eta`; operators load counts pick + floor + count tasks.
- **Gate W5:** shipment tabs `IN_TRANSIT`, `AT_DOCK`, `RECEIVING`, `RECEIVED`; ASN header / line
  fields; licence + reefer fields; hold `reasonCode`; override `reasonCode`; handover returns
  `receivingId`; hold-resolve `ACCEPT_WITH_DEBIT_NOTE` drafts a DN.
- **Notifications (notification-service):** `GET /v1/notifications` filters `warehouseId`, `kind`,
  `priority`, `tag`, `archived`, `sort=critical_first`; items add `kind`, `tags`, `actionLabel`,
  `deepLink`, `requiresAck`, `acknowledgedAt`, `warehouse`; `GET /unread-count` →
  `{unreadCount, notifications, announcements}` (+ `warehouseId`); `POST /:id/acknowledge`;
  `POST /v1/admin/notifications/announcements`; consumers `warehouse.alert_raised.v1` (HIGH / CRITICAL),
  `warehouse.user_notice.v1`, `warehouse.bins_frozen.v1`.

### Breaking changes for the admin panel / clients

- `POST /gate/entries`: bay required. `POST /gate/appointments`: PO, ASN or shipment required.
- `POST /stock/quality/release`: 409 `GRN_PENDING`; `quality.release_local` accepted under decision 8.
- Stock adjustments: always PENDING_APPROVAL; matrix tier decides the approver key.
- `/fulfilment/dashboard/status-mix`: new `buckets` (old `slices` still sent).
- `POST /stock/receipts`: vendor inbound refused (use `/receiving`).
- `POST /stock/moves`: storage rules enforced (422 `INCOMPATIBLE_BIN`).
- Restock approve: permission from the matrix; response adds `po`.
- `GET /stock/overview/warehouses`: totals moved to `meta.totals`.
- Bin `usedWeightKg` / `usedVolumeM3`: same names, now computed (columns dropped).

### Future (no data source yet)

Live scale / CCTV / OCR / IoT temperature, sensors and cold items out; printer discovery; "Import CN";
repack; RTV dispatch + debit-note ledger posting; pick accuracy, quota, route optimisation, device
pairing; pallets / containers / isometric map; JIT SLA window; valuation at cost; pricing-service
producer; product-KPI deltas (no daily SKU snapshot); ASN step in the traceability chain (receiving has
no ASN number); vendor-side ASN and document requests; admin-panel screen fixes for the breaking list.

## D-75 · Warehouse Figma v3 (101 screens) — 05 fulfilment, 06 picking + packing, 07 / W11 dispatch, W18 fleet

Built 2026-12-09 / 10 (P1–P6). Decision record: `docs/decisions.md` D-75 (P1–P5, with the as-built
notes). Same conventions as D-74: panel prefix `/v1/wms` (scoped), the same handlers on `/v1/admin/wms`
(GLOBAL grants); every create / quantity move takes `Idempotency-Key` (same key + other body → 422
`IDEMPOTENCY_KEY_REUSED`); editable rows take `expectedVersion`; lists are keyset (`cursor`, `limit` ≤ 50).

**Order flow:** prepaid order → admin confirm in OMS (unchanged) → shipment RELEASED → job
`shipment-released` runs auto FEFO (`fulfilment.autoAllocate`, default on; a short line raises SHORTAGE
and the shipment stays RELEASED) → job `invoice-order` issues the GST invoice from the **planned** lines
(`fulfilment.invoiceAt` = CONFIRMATION, default; GATE_OUT = the old D-61 timing, no code change) → 05.07
pick plan → **Confirm & assign** (task + picker push) → scan-checked picking (WRONG_BIN / WRONG_BATCH /
WRONG_SKU / EXCESS / UNKNOWN_CODE are refused and logged) → short pick (picker reports, a supervisor ≠
reporter reallocates to the next FEFO lot or escalates; the bin gets a BIN_LOCATION block + a count) →
waves / carts / put-walls → scan-to-pack → packages → verify each package → `pack/complete` (= QC PASS)
→ stage → dispatch wizard: fit check → schedule → checklist → scan-out (staff + driver acknowledgement
for drivers without the app; app drivers keep D-67 pickup custody) → depart → POD → closure.

- **Invoice changes after confirmation** (amendment, partial ship, cancelled lines, split): the order's
  dirty flag is set in the same transaction; the job voids (full credit note) and re-issues. Quantity
  moved between two shipments of one order settles in the job's second pass. A shipment still refused
  after 3 tries gets `invoiceError` + an INVOICE alert; staff retry with `POST …/invoice`. **CA sign-off
  before production:** tax point at confirmation; delivery note enough for vet medicines
  (`docs/invoices/gst-compliance.md`).
- **No batch on the invoice.** Batch + expiry per line are on the delivery note
  (`GET /fulfilment/shipments/{id}/manifest.pdf`). A batch change never re-issues the invoice.
- **Cut-over:** the new depart gates (checklist, scan-out / custody, load plan when confirmed) apply only
  to trips with `flowVersion = 1` (created after the deploy). Older trips depart with the old rules.
- **Re-delivery:** REATTEMPT `{slotStart, slotEnd}` on a later day joins a new trip as leg 2+ (packages
  are scanned out again; e-way bill validity, fit check, scan-out re-checked; no second invoice or stock
  move). A leg that fails again needs a new decision. RETURN uses the existing return to warehouse.
- **Tracking link:** created at dispatch, 128-bit bearer token, never in events, logs or stored
  notification text (SMS text is filled at send time, stored masked). Expiry moves with the status
  (30 days while open, 7 days after delivery, at once on cancel / return). Rotate = manual
  (`POST …/tracking-link`); the old link answers 410.
- **Fleet (W18):** vehicle size / cold fields; load plan from package L×W×H (unsized boxes counted
  apart); stop order + ETA; per-stop outcome; closure (a note is required when loaded ≠ delivered +
  failed + returned); running costs (paise, immutable: only ACTIVE → VOID, DB trigger); maintenance
  (SCHEDULED → IN_PROGRESS → DONE / CANCELLED; a vehicle on a trip cannot start a service and a vehicle
  in service cannot take a trip). Insurance / fitness dates and temperatures come from logistics-service
  (`docs/logistics/README.md`).

**Settings** (`db:seed`): `fulfilment.autoAllocate` (true), `fulfilment.invoiceAt` (CONFIRMATION),
`fulfilment.highValuePaise` (2500000, 05.20 high-value tab), `fulfilment.carrierDivisor` (5000,
dimensional weight), `fulfilment.redeliveryHoldDays` (3).

**Permissions:** new `fulfilment.supervise` (warehouse scope, sensitive): short-pick resolve, wave
release / close / cancel, zone operators, slot empty-confirm, consumables restock approve / receive.
Reused: `inventory.pick` (pick scan, short-pick report), `fulfilment.manage` (assign, pack, verify),
`fulfilment.fefo_override` (a lot that is not next in FEFO), `logistics.dispatch_assign` (wizard,
scan-out, courier, gate link, tracking, load plan, stop order), `logistics.delivery_exception_manage`
(REATTEMPT / RETURN), `logistics.fleet_manage` (vehicle fields, costs, maintenance), `warehouse.configure`
(containers, stations, materials), `inventory.restock_request` (consumables request). Maker ≠ checker:
short pick, restock, REATTEMPT / RETURN.

**Jobs:** queue `warehouse-fulfilment-jobs` (concurrency 4): `shipment-released`, `invoice-order`
(8 attempts, 30 s exponential base, one job id per order). Main queue: `maintenance-due` (delayed, 09:00
IST the day before), scan-log partitions (with the trip-ping job, 6 months). The 5-minute `alerts-sweep`
recovers stuck RELEASED shipments and dirty invoices, raises re-delivery hold and MAINTENANCE_DUE alerts
(MEDIUM within 3 days, HIGH when overdue). Dead-letter check now uses each job's own attempts.

**Events:** new `shipment.notify_requested.v1 {shipmentId, template, channel}` (notification-service:
`shipment.dispatched` with `{{trackingUrl}}`, `shipment.slot_confirmed`). Reused
`warehouse.user_notice.v1` (picker assigned, short pick, restock, maintenance due, invoice blocked),
`shipment.status_changed.v1`, `dispatch.trip_changed.v1`.

**Speed:** in-process p95 of the D-75 reads on the test DB: `tests/integration/d75.p95.db.test.ts`
(`WAREHOUSE_P95=1`, 10 in flight, fails above 200 ms, marks reads above 50 ms). Live run through the
gateway: `scripts/load.ts` (D-75 paths added).

### New routes (generated from the admin contract, 2026-12-10)

| Area                      | Route                                                         | Screen / summary                                                                    | Permission                      |
| ------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------- |
| Dispatch wizard & courier | `GET /dispatch/activity`                                      | Dispatch activity feed                                                              | `fulfilment.view`               |
| Dispatch wizard & courier | `GET /dispatch/board`                                         | Dispatch board (W11.01)                                                             | `fulfilment.view`               |
| Dispatch wizard & courier | `GET /dispatch/board/kpis`                                    | Dispatch KPIs (07 overview / W11.01)                                                | `fulfilment.view`               |
| Dispatch wizard & courier | `GET /dispatch/courier-consignments`                          | Courier consignments (W11.11)                                                       | `fulfilment.view`               |
| Dispatch wizard & courier | `GET /dispatch/courier-consignments/{id}`                     | Courier consignment                                                                 | `fulfilment.view`               |
| Dispatch wizard & courier | `GET /dispatch/shipments/{id}/readiness`                      | Order dispatch details (W11.02)                                                     | `fulfilment.view`               |
| Dispatch wizard & courier | `GET /dispatch/trips/{id}/checklist`                          | Dispatch checklist (W11.05)                                                         | `fulfilment.view`               |
| Dispatch wizard & courier | `GET /dispatch/trips/{id}/scan-out`                           | Scan-out state (W11.06)                                                             | `fulfilment.view`               |
| Dispatch wizard & courier | `POST /dispatch/courier-consignments`                         | Book a courier (AWB)                                                                | `logistics.dispatch_assign`     |
| Dispatch wizard & courier | `POST /dispatch/courier-consignments/{id}/cancel`             | Cancel a courier booking                                                            | `logistics.dispatch_assign`     |
| Dispatch wizard & courier | `POST /dispatch/courier-consignments/{id}/handover`           | Hand over to the courier                                                            | `logistics.dispatch_assign`     |
| Dispatch wizard & courier | `POST /dispatch/trips/{id}/acknowledge`                       | Driver signs for the load                                                           | `logistics.dispatch_assign`     |
| Dispatch wizard & courier | `POST /dispatch/trips/{id}/checklist/confirm`                 | Confirm the checklist                                                               | `logistics.dispatch_assign`     |
| Dispatch wizard & courier | `POST /dispatch/trips/{id}/gate-entry`                        | Link the truck gate entry (W11.12)                                                  | `logistics.dispatch_assign`     |
| Dispatch wizard & courier | `POST /dispatch/trips/{id}/scan-out`                          | Scan a box onto the truck                                                           | `logistics.dispatch_assign`     |
| Dispatch wizard & courier | `POST /dispatch/trips/fit-check`                              | Fit check (W11.03, read only)                                                       | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/fleet/board`                                   | Fleet board (W18.01)                                                                | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/fleet/running-cost`                            | Fleet running cost                                                                  | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/fleet/summary`                                 | Fleet dashboard KPIs (W18.01)                                                       | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/maintenance`                                   | Vehicle services (W18.11)                                                           | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/trips/{id}/closure`                            | Trip closure & reconciliation (W18.09)                                              | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/trips/{id}/costs`                              | Trip running cost (W18.10)                                                          | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/trips/{id}/load-plan`                          | Load plan (W18.04)                                                                  | `fulfilment.view`               |
| Fleet operations (W18)    | `GET /dispatch/vehicles/{id}/maintenance`                     | Vehicle maintenance (W18.11)                                                        | `fulfilment.view`               |
| Fleet operations (W18)    | `PATCH /dispatch/trips/{id}/route`                            | Reorder stops / set the ETA (W18.05)                                                | `logistics.dispatch_assign`     |
| Fleet operations (W18)    | `POST /dispatch/maintenance/{id}/cancel`                      | Cancel a service                                                                    | `logistics.fleet_manage`        |
| Fleet operations (W18)    | `POST /dispatch/maintenance/{id}/complete`                    | Complete a service                                                                  | `logistics.fleet_manage`        |
| Fleet operations (W18)    | `POST /dispatch/maintenance/{id}/start`                       | Start a service                                                                     | `logistics.fleet_manage`        |
| Fleet operations (W18)    | `POST /dispatch/trips/{id}/costs`                             | Save running costs                                                                  | `logistics.fleet_manage`        |
| Fleet operations (W18)    | `POST /dispatch/trips/{id}/costs/{costId}/void`               | Void a running cost line                                                            | `logistics.fleet_manage`        |
| Fleet operations (W18)    | `POST /dispatch/trips/{id}/load-plan/confirm`                 | Confirm the load plan                                                               | `logistics.dispatch_assign`     |
| Fleet operations (W18)    | `POST /dispatch/vehicles/{id}/maintenance`                    | Schedule a service                                                                  | `logistics.fleet_manage`        |
| Fulfilment control        | `GET /fulfilment/control/summary`                             | 05.01 control overview                                                              | `fulfilment.view`               |
| Fulfilment control        | `GET /fulfilment/ops/orders`                                  | 05.20 priority orders                                                               | `fulfilment.view`               |
| Fulfilment control        | `GET /fulfilment/orders/{orderId}/allocation`                 | 05.06 auto allocation decision                                                      | `fulfilment.view`               |
| Fulfilment control        | `GET /fulfilment/shipments/{id}/documents`                    | 05.04 payment & documents                                                           | `fulfilment.view`               |
| Fulfilment control        | `GET /fulfilment/shipments/{id}/pick-plan`                    | 05.07 auto pick plan                                                                | `fulfilment.view`               |
| Fulfilment control        | `POST /fulfilment/shipments/{id}/assign`                      | 05.07 Confirm & assign                                                              | `fulfilment.manage`             |
| Fulfilment control        | `POST /fulfilment/shipments/{id}/invoice`                     | Issue / retry the confirmation invoice                                              | `fulfilment.manage`             |
| Handover & tracking       | `GET /fulfilment/shipments/{id}/delivery-attempts`            | W11.10 delivery attempts                                                            | `fulfilment.view`               |
| Handover & tracking       | `GET /fulfilment/shipments/{id}/notifications`                | W11.13 messages sent (log)                                                          | `fulfilment.view`               |
| Handover & tracking       | `GET /fulfilment/shipments/{id}/tracking-link`                | W11.13 tracking link (masked)                                                       | `fulfilment.view`               |
| Handover & tracking       | `POST /fulfilment/shipments/{id}/documents`                   | W11.05 enter e-way bill / LR copy                                                   | `logistics.dispatch_assign`     |
| Handover & tracking       | `POST /fulfilment/shipments/{id}/documents/{docId}/cancel`    | W11.05 cancel a document                                                            | `logistics.dispatch_assign`     |
| Handover & tracking       | `POST /fulfilment/shipments/{id}/notify`                      | W11.13 message the buyer                                                            | `logistics.dispatch_assign`     |
| Handover & tracking       | `POST /fulfilment/shipments/{id}/tracking-link`               | W11.13 rotate the tracking link                                                     | `logistics.dispatch_assign`     |
| Packing                   | `GET /fulfilment/pack-materials`                              | 06.31 packing materials                                                             | `fulfilment.view`               |
| Packing                   | `GET /fulfilment/pack-materials/requests`                     | 06.33 restock requests                                                              | `fulfilment.view`               |
| Packing                   | `GET /fulfilment/pack-materials/stock`                        | 06.32 packing material stock                                                        | `fulfilment.view`               |
| Packing                   | `GET /fulfilment/pack-stations`                               | 06.07 packing stations                                                              | `fulfilment.view`               |
| Packing                   | `GET /fulfilment/shipments/{id}/cartonisation`                | 06.31 carton recommendation                                                         | `fulfilment.view`               |
| Packing                   | `GET /fulfilment/shipments/{id}/manifest.pdf`                 | 05.04 delivery note (PDF)                                                           | `fulfilment.view`               |
| Packing                   | `GET /fulfilment/shipments/{id}/packing`                      | 06.07 pack order                                                                    | `fulfilment.view`               |
| Packing                   | `PATCH /fulfilment/pack-materials/{id}`                       | 06.31 change a packing material                                                     | `warehouse.configure`           |
| Packing                   | `PATCH /fulfilment/pack-materials/{id}/stock`                 | 06.32 set minimum / reorder quantity                                                | `warehouse.configure`           |
| Packing                   | `PATCH /fulfilment/pack-stations/{id}`                        | 06.07 change a packing station                                                      | `warehouse.configure`           |
| Packing                   | `POST /fulfilment/pack-materials`                             | 06.31 add a packing material                                                        | `warehouse.configure`           |
| Packing                   | `POST /fulfilment/pack-materials/requests`                    | 06.33 request a restock                                                             | `inventory.restock_request`     |
| Packing                   | `POST /fulfilment/pack-materials/requests/{id}/approve`       | 06.33 approve a restock                                                             | `fulfilment.supervise`          |
| Packing                   | `POST /fulfilment/pack-materials/requests/{id}/cancel`        | 06.33 cancel a restock                                                              | `inventory.restock_request`     |
| Packing                   | `POST /fulfilment/pack-materials/requests/{id}/receive`       | 06.33 receive a restock                                                             | `fulfilment.supervise`          |
| Packing                   | `POST /fulfilment/pack-materials/requests/{id}/reject`        | 06.33 reject a restock                                                              | `fulfilment.supervise`          |
| Packing                   | `POST /fulfilment/pack-stations`                              | 06.07 add a packing station                                                         | `warehouse.configure`           |
| Packing                   | `POST /fulfilment/shipments/{id}/cartonisation/apply`         | 06.31 save the packing plan                                                         | `fulfilment.manage`             |
| Packing                   | `POST /fulfilment/shipments/{id}/pack/complete`               | 06.10 complete packing                                                              | `fulfilment.manage`             |
| Packing                   | `POST /fulfilment/shipments/{id}/pack/scan`                   | 06.34 scan picked units                                                             | `fulfilment.manage`             |
| Packing                   | `POST /fulfilment/shipments/{id}/packages/{packageId}/verify` | 06.09 verify a package                                                              | `fulfilment.manage`             |
| Packing                   | `PUT /fulfilment/shipments/{id}/packages`                     | 06.07 / 06.08 save packages                                                         | `fulfilment.manage`             |
| Picking                   | `GET /fulfilment/pick-containers`                             | 06.46 carts & put-walls                                                             | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/pick-containers/{id}`                        | Cart / put-wall                                                                     | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/pnp/summary`                                 | 06.01 / 06.30 pick & pack dashboard                                                 | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/processing/by-zone`                          | 06.02 open picks by zone                                                            | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/scans/recent`                                | 06.30 recent scans                                                                  | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/shipments/{id}/pick-path`                    | 06.51 pick path of a shipment                                                       | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/short-picks`                                 | 06.53 short picks                                                                   | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/short-picks/{id}`                            | 06.54 short pick                                                                    | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/tasks/{taskId}/pick-lines`                   | 06.M02 pick lines of a task                                                         | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/waves`                                       | 06.42 waves                                                                         | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/waves/{id}`                                  | 06.43 wave                                                                          | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/waves/{id}/pick-path`                        | 06.51 wave pick path                                                                | `fulfilment.view`               |
| Picking                   | `GET /fulfilment/waves/eligible`                              | 06.42 orders ready for a wave                                                       | `fulfilment.view`               |
| Picking                   | `PATCH /fulfilment/pick-containers/{id}`                      | Edit a cart / put-wall                                                              | `warehouse.configure`           |
| Picking                   | `PATCH /fulfilment/waves/{id}/zones/{zoneId}`                 | 06.45 zone operator                                                                 | `fulfilment.supervise`          |
| Picking                   | `POST /fulfilment/pick-containers`                            | Add a cart / put-wall                                                               | `warehouse.configure`           |
| Picking                   | `POST /fulfilment/pick-containers/{id}/slots/{slotNo}/empty`  | Confirm a slot was emptied                                                          | `fulfilment.supervise`          |
| Picking                   | `POST /fulfilment/shipments/{id}/pick/scan`                   | 06.04 scan & pick                                                                   | `inventory.pick`                |
| Picking                   | `POST /fulfilment/shipments/{id}/short-picks`                 | 06.M03b report a short pick                                                         | `inventory.pick`                |
| Picking                   | `POST /fulfilment/short-picks/{id}/cancel`                    | Withdraw a short pick                                                               | `inventory.pick`                |
| Picking                   | `POST /fulfilment/short-picks/{id}/escalate`                  | 06.54 escalate a short pick                                                         | `fulfilment.supervise`          |
| Picking                   | `POST /fulfilment/short-picks/{id}/reallocate`                | 06.54 reallocate a short pick                                                       | `fulfilment.supervise`          |
| Picking                   | `POST /fulfilment/waves`                                      | 06.42 plan a wave                                                                   | `fulfilment.manage`             |
| Picking                   | `POST /fulfilment/waves/{id}/cancel`                          | Cancel a planned wave                                                               | `fulfilment.supervise`          |
| Picking                   | `POST /fulfilment/waves/{id}/close`                           | 06.43 close a wave                                                                  | `fulfilment.supervise`          |
| Picking                   | `POST /fulfilment/waves/{id}/consolidate`                     | 06.47 consolidate                                                                   | `fulfilment.manage`             |
| Picking                   | `POST /fulfilment/waves/{id}/release`                         | 06.43 release a wave                                                                | `fulfilment.supervise`          |
| Picking                   | `POST /fulfilment/waves/{id}/slots`                           | 06.46–06.48 assign cart / put-wall slots                                            | `fulfilment.manage`             |
| Pickup custody            | `GET /v1/logistics/trips/{tripId}/cold-chain`                 | Cold chain of a trip (W18.12)                                                       | `logistics.consignment_view`    |
| Public tracking           | `GET /v1/public/track/{token}`                                | W11.13 customer tracking page (410 when expired / rotated; per-IP limit)            | none (bearer token in the path) |
| Internal                  | `GET /internal/shipments/{id}/tracking-link`                  | Link for the SMS sender (notification-service, service token)                       | service token                   |
| Driver app (logistics)    | `POST /v1/driver-app/issues`                                  | W18.07 report BREAKDOWN / ACCIDENT / ROAD_BLOCK (repeat returns the open exception) | driver session                  |

### Changed routes (additive unless marked)

- **05:** `GET /fulfilment/orders/{id}` adds `paymentVerified`, `deliveryType`, `dueAt`. The documents read
  shows the invoice from the shipment cache (no order-service call): ISSUED · UPDATING · ERROR, replaced
  number, retry flag.
- **06 picking:** processing rows add `coldRequired`, `zoneCodes`, `assigneeName`, `packs`; `stage=picked`
  and a type filter; `processing/kpis` adds assigned, high priority due today, cold, ready. Pick list lines
  add quality, pallet, image. `allocation-summary` adds picked, difference, MATCHED / SHORT. Exceptions add
  the WRONG_BATCH cause, `scannedRef`, `evidenceKeys`, `shipmentId` / `orderId` filters, `nextFefo[]`.
  `/floor/my-tasks` pick rows add the first lines (bin, pallet, image).
- **06 packing:** `stage=packing` rows add `coldRequired`, `packs` (packer = `assigneeName`); KPIs
  awaiting, normal, cold, due today. Packages add material, L×W×H, net kg, status, checks, photos. The old
  `POST /pack` and `POST /qc` stay for API compatibility.
- **07 / W11:** carriers add `coldCapable`, `routeIds`, `slaHours` (type COURIER); vehicles and drivers
  add `busy`, `currentTripNo`, cold range; trip create / add-shipments accept re-delivery legs; trips add
  `windowStart` / `windowEnd` and list `from` / `to`; routes add `transitMinutes`, `distanceKm`; trip detail
  adds `steps[]`, `blockers`, `assignmentVersion`; tracking adds `batteryPct`, loggers, packages scanned;
  POD adds `sealsIntact`, `sealNos`, `receivedPackages` (OTP shown as "verified at"); exception resolve
  adds REATTEMPT `{slotStart, slotEnd}` and RETURN; gate purpose DISPATCH_TRIP (gate-in on a LOADING or
  BOTH bay).
- **W18:** vehicles add `capacityM3`, `coldCapacityKg`, `coldMinC` / `coldMaxC`, `make`, `model`,
  `fuelType`, availability, next service due; drivers add availability and default vehicle; the trip route
  adds the delivery outcome per stop.

### Breaking changes for the admin panel / clients

- Trips created after the deploy (`flowVersion = 1`) depart only with a confirmed checklist for the
  current assignment and a complete scan-out + driver acknowledgement (app drivers: custody ACCEPTED);
  409 `CHECKLIST_NOT_CONFIRMED` / `SCAN_OUT_INCOMPLETE` / `DRIVER_ACK_MISSING`.
- A dispatch-trip gate entry gets no outward pass or exit before the trip departs (409).
- Trip create / add-shipments: 409 `ON_COURIER` for a shipment with a live courier booking; 422
  `VEHICLE_NOT_ACTIVE` for a vehicle in maintenance.
- Trip complete (staff): 422 `CLOSURE_NOTE_REQUIRED` when loaded ≠ delivered + failed + returned.
- REATTEMPT / RETURN: the resolver must not be the reporter.
- `pick/complete` refuses while a short pick or a SHORTAGE exception is open on the shipment.
- `pack/complete` needs every package VERIFIED and every picked unit pack-scanned.
- Invoices are issued at confirmation by default (`fulfilment.invoiceAt`); every later line change sends
  a credit note + a new invoice.
- notification-service: `shipment.dispatched` and staff "Notify" are HIGH priority (SMS is sent only at
  HIGH / CRITICAL).

### Deploy checklist

- Migrations `20261231300000` … `20261231340010` (15 folders, P1–P5; local test DB only so far). Enum
  values are in their own files; indexes are one CONCURRENTLY statement per file. The notification
  template migration (`20261231330040`) must land before the notification-service deploy.
- `pnpm db:seed`: the five settings above, the notification templates, permission `fulfilment.supervise`
  (give it to supervisors; not to pickers / packers).
- Env: `TRACKING_LINK_BASE_URL` = the public tracking page base (`.env` has the local value);
  `NOTIFICATION_SERVICE_URL`; gateway allowlist `/v1/public/track/*`.
- Redis queue on (`JOBS_ENABLED`): the fulfilment queue worker starts with the service.
- CA sign-off before production: invoice at confirmation, and the delivery note for vet medicines
  (else set `fulfilment.invoiceAt` = GATE_OUT).
- Evidence photos use media purpose `wms_evidence`; the Spaces bucket is public today (fix needs an OK).

### Future (no data source yet)

Vendor fulfilment fallback (05.06 step 3 shows NOT_AVAILABLE); maps provider (route optimisation, road
ETA); telematics (continuous vehicle / box temperature, phone battery from driver-app pings); Bluetooth
cold-box pairing (app); live scale readings; e-way bill and e-invoice IRN APIs; courier aggregator (AWB,
labels, webhooks); WhatsApp; FASTag / fuel-card feeds; running-cost receipt photos; driver performance
score; cost per km; GST delivery challan for non-sale moves; a tracked staging location for goods held for
re-delivery.

## D-77 · Warehouse Figma v4 — 08 Transfers, 09 Quality & Compliance, 10 Returns, 11 Vendor & Settlement

Built 2026-12-11 (P0–P9, back to back). Decision record: `docs/decisions.md` D-77. Same conventions as
D-74 / D-75: `/v1/wms` (scoped) and `/v1/admin/wms` (GLOBAL); `Idempotency-Key` on creates and quantity
moves; `expectedVersion` on editable rows; reasons 5–500 characters; keyset lists. Settlement money lives
in the new **vendor-service** (`docs/vendor/README.md`). Screen → API map: the plan table in D-77 and
the Swagger tags at `/api-docs`.

| Area                    | Feature (warehouse-service unless named)                           | Main flow                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W15 Exceptions          | `fulfilment` exception flow                                        | raise (types + links + vendor) → assign → investigation → PENDING_APPROVAL → approve (`inventory.exception_approve`, ≠ raiser / investigator) or return; cancel with reason. SLA in **working minutes** on the warehouse calendar (fallback Mon–Sat 09:30–18:30 IST); escalation rides the 5-min `alerts-sweep` → `warehouse.exception_escalated.v1`. Rules `/fulfilment/exception-rules`, analysis + CSV.                                                                                                                                                                                                                                                                                                              |
| W12 Transfers, W21.08   | `transfers`                                                        | request → approve (RESTOCK tier) → dispatch = PICKING (stock leaves AVAILABLE) → scan out → scan-out (READY) → DC / STI + e-way no. → trip depart (READY + issued doc) → scan in → receive (QC_HOLD + CN) → claim (TCL, GLOBAL approval; transit loss → WRITTEN_OFF / DAMAGED; FarmX bears it, or the carrier when it is liable) → complete. Lanes; replenishment engine job 02:45 IST. Same GSTIN → challan, different → stock-transfer invoice (CA sign-off on value), missing → 409 `GSTIN_MISSING`.                                                                                                                                                                                                                 |
| W14 Quarantine          | `quarantine` + quality-service recalls                             | hold (QH) → investigation (QI, shared with cold chain) → decide → disposition RELEASE (Super Admin `inventory.quarantine_release`) / RTV (vendor-owned goods on a delivery challan, FarmX-owned goods with a debit note; D-84) / DISPOSAL (write-off WO: QA → Finance → certificate → POSTED). Who pays comes from the reason: expiry, ageing and vendor-caused are the vendor's own loss (nothing is paid, nothing is charged); damage / loss in custody → FarmX, SOR/JIT gets a LOSS title event. Expiry buckets 0-30 / 31-60 / 61-90 / expired. Recall REC- quarantines at once; Super Admin approve = RECALL + notices (resend 10-min cooldown, customer ack).                                                      |
| W10 Cold chain          | `coldchain`                                                        | IoT ingest `POST /v1/iot/coldchain/readings` (gateway key `kid.secret`, ≤ 500 readings, replay-safe rollup, MKT) + manual readings; excursions EXC- (one OPEN per device) with delayed L1 / L2 / HOLD jobs + 15-min `cold-sweep`; HOLD opens W14 holds. Devices, gateway keys (secret shown once), alarm / stability policies (maker ≠ activator), qualifications, calibrations, calendar, register CSV, packing spec, asset KPIs, coolant conditioning. Admin room page = `ColdRoomPage`.                                                                                                                                                                                                                              |
| W17 Returns             | order-service `returns` + warehouse `returns`                      | RET- request (qty ≤ delivered − returned) → approve (biologicals: `returns.biological_approve` + integrity note) → `order.return_approved.v1` → warehouse expect → pickup → receive (RETURNED + RT CN) → grade → disposition (RESTOCK; biological restock = Super Admin; HOLD / RTV / DISPOSAL via W14) and who bears it (D-84 below) → `warehouse.return_updated.v1` snapshot → settle → credit-note request CNR (approve issues the credit note + refund in one transaction). RTO is created inside return-to-warehouse.                                                                                                                                                                                              |
| W20 Compliance, W16     | `compliance` + order-service `invoices.einvoice` + quality summary | licence / Rx rule **versions** (maker → checker `compliance.rule_approve`, effective-dated), buyer licence register, e-way register (Part-B, extend, history), compliance queue ORD / EWB / TRF / RTV + review marks; an open COMPLIANCE exception blocks the document (409 `COMPLIANCE_FLAG`). E-invoice provider `off` (prod) / `mock`.                                                                                                                                                                                                                                                                                                                                                                               |
| W19.01–.03, .06, W21.09 | `consignment` + `valuation`                                        | ownership rules OWR- (maker `vendors.manage` → checker `vendors.approve`, never retroactive, trigger default FULFILMENT, at most 180 days); title events TRANSFER / REVERSAL / LOSS / KEPT → `warehouse.title_transferred.v1` / `title_reversed.v1` → vendor-service payables; SOR ageing job 03:15 IST, counted from the vendor's challan (day 150 DUE flag → `warehouse.sor_return_due.v1`, day 170 → SOR_AGEING hold + RTV draft, storage charge after day 195 only when `SOR_STORAGE_PAISE_PER_UNIT_DAY` > 0); valuation monthly WAC + FIFO snapshot (1st), review → lock by another finance user; `valuationService.unitCosts` (latest WAC, else last PO price) values write-offs, RTV, transfer documents and K5. |

**K5 (#50):** FARMX-owned write-offs at `unitCosts` + SOR/JIT loss at the vendor LOSS payable (vendor-service
`/internal/settlements/loss-totals`, new tile `sorLossValue`; vendor-service down → that tile is unavailable).

**Events:** published `warehouse.exception_escalated.v1`, `warehouse.cold_excursion_escalated.v1`,
`warehouse.sor_return_due.v1` (notification-service, template `warehouse.alert_raised`),
`warehouse.vendor_charge_raised.v1`, `warehouse.title_transferred.v1`, `warehouse.title_reversed.v1`
(vendor-service), `warehouse.return_updated.v1` (order-service). Consumed `order.return_approved.v1`.

**Speed:** `tests/integration/d77.p95.db.test.ts` (`WAREHOUSE_P95=1`): 36 D-77 reads, every p95 one at a
time ≤ 47 ms on 5434; with 10 in flight all ≤ 132 ms except the transfers list (249 ms). `scripts/load.ts`
has the D-77 paths (live run pending).

### Deploy checklist

- Migrations `20261231430000` … `20261231490000` (warehouse, order, quality) + vendor
  `20261231500000`, on the private 5434 DB only so far — **Neon only with the owner's OK**. Enum values
  are in their own files.
- `pnpm db:seed`: permission keys `inventory.exception_approve`, `compliance.rule_approve`,
  `invoices.manage`, `invoices.approve`, `settlements.manage` (+ the existing `cold_chain.*`,
  `returns.*`, `quality.recall_approve`, `inventory.quarantine_release`).
- Env: `VENDOR_SERVICE_URL`, `EWAY_BILL_THRESHOLD_PAISE`, `SOR_STORAGE_PAISE_PER_UNIT_DAY` (0 until agreed),
  order `EINVOICE_PROVIDER=off`; gateway route `/v1/iot/coldchain` (gateway keys per IoT gateway,
  created in the admin panel).
- CA sign-off: STI value basis, commission GST basis, TDS 194Q / TCS.
- Evidence uses media purposes `wms_evidence` / `wms_document`; the Spaces bucket is public today (fix
  needs an OK).

### Future (no data source yet)

Real IRP e-invoice and NIC e-way APIs (GSP), live GSTIN lookup; SMS / WhatsApp / IVR / strobe escalation;
logger vendor connectors; LIMS; coolant tags per box; customer-app return request; driver-app pickup stop
with OTP; carrier recovery on transit claims; vendor election in the portal; future-dated ownership
rules (a rule takes effect at approval); pallet-based storage fee; per-warehouse SLA overrides; ads pause
on recall; W20.08 statutory registers, W20.09 audit export; legal title / GST liability per model
(client decision).

## D-78 · Warehouse Figma v5 ("FarmX Warehouse new") — API changes C01–C55, new N01–N51, decisions D1–D14

Gap report: `farmX-warehouse-main/WAREHOUSE_API_GAP_ANALYSIS.md` (ids C/N/D below come from it). User decisions
2026-12-11: D1 read-only invoice docs · D2 request only · D3 GRN approval + comments · D4 reprint approval · D5 supplier
invoice, finance approves · D6 count session (team + pause) · D7 same-SKU batch change · D8 page numbers + total · D9 main
menu frame · D10 invite only · D11 encrypted warehouse bank account · D12 free-form task · D13 Create Batch / add product
at gate / one-form GRN · D14 `print.printAfterGrn` default on. All routes exist on `/v1/wms` (scoped) and `/v1/admin/wms`
(GLOBAL) unless marked.

### Slices

| Slice                                   | Ids                                     | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gate                                    | C06–C11, N04, N05, N30–N33, D13         | PO ASN reminder, add product at gate, page + total on gate lists                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Receiving                               | C13–C16, N06, N07, D3 (N35–N39), D13    | `receiving/:id/grn/submit` → admin approve / reject (subject `GRN`, key `receiving.grn_approve`), comments, timeline, `POST stock/batches`, `POST receiving/quick`. Setting `receiving.grnApprovalRequired` default OFF                                                                                                                                                                                                                                                                                                       |
| Labels                                  | C17–C20, N08, D4 (N40–N43), D14         | `labels/reprint-requests` (subject `LABEL_REPRINT`, key `labels.reprint_approve`)                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Floor, stock, counts, refill, dashboard | C01–C03, C21–C32, N09–N16, N50, N51, D6 | count sessions with several counters + pause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Outbound                                | C04, C05, C33–C46, N21                  | `GET compliance/documents`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Ops                                     | C47–C51, N17–N20, N22; quality C50, N23 | `GET /v1/quality/dashboard` (quality-service)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Team                                    | N01, N02, D12                           | `GET team/summary`, `GET team/tasks` (one list over pick, put-away, replenish, bin transfer, counts, free-form; numbered pages ≤ 500 rows), `POST team/tasks` (Idempotency-Key, TT-YYMM-####), `GET/PATCH team/tasks/:id`, `POST team/tasks/:id/cancel`                                                                                                                                                                                                                                                                       |
| Setup                                   | N03, N24, N25, N29, C53                 | `GET approvals/inbox` (my requests across every approval source), `GET integrations/status`, `GET audit` (≤ 92 days), `GET settings/numbering`; `GET /wms/me` adds employeeCode, jobTitle, shift, preferences                                                                                                                                                                                                                                                                                                                 |
| Account (auth-service)                  | C54, N26–N28, N34                       | `GET/PUT /v1/me/preferences` (versioned; language en only), `GET /v1/me/activity` (+ `export.csv`, ≤ 5,000 rows, ≤ 92 days), personal fields (dob, gender, addresses) on `PATCH /v1/me`, work fields (department, reportingTo, joinedAt, employmentType) on admin user edit; internal `GET /internal/users/:id/panel-profile`                                                                                                                                                                                                 |
| Firm documents + bank (C52, D11)        | —                                       | `documents[]{docType, receipt}` (GST_CERTIFICATE, ADDRESS_PROOF, AGREEMENT; one file per type) on `POST/PATCH /v1/admin/warehouses`; `GET` returns `documents[]` (signed URLs) and a masked `bankAccount`. `PUT /v1/admin/warehouses/:id/bank-account` (expectedVersion 0 adds) and `GET …/bank-account` (full number, audited, `no-store`) need GLOBAL `warehouse.bank_manage`. Account number AES-256-GCM (`WAREHOUSE_BANK_KEYS` / `WAREHOUSE_BANK_KID`, D-77 payee pattern); unset keys → 503                              |
| Notifications (C55)                     | —                                       | notification-service categories STOCK, TRANSFER, RECEIVING, DISPATCH, ADJUSTMENT (+ SYSTEM) listed for staff on `/v1/notifications/preferences`, default on; warehouse alerts map by type (stock → STOCK, gate / delay / invoice / exception → DISPATCH, count due → ADJUSTMENT, bins frozen → ADJUSTMENT)                                                                                                                                                                                                                    |
| Supplier invoices (D5)                  | N44–N49                                 | `POST receiving/:id/supplier-invoice` (Idempotency-Key; GRN must be posted; lines matched to GRN accepted units + PO rate; SI-YYMM-####), `GET stock/accounting/documents` (page + total, `meta.summary` = status donut + pending-invoice KPI), `GET …/:id` (lines, documents, timeline), `POST …/:id/verify` / `approve` / `reject`. PENDING → VERIFIED (`accounting.verify`, note on mismatch) → POSTED (`accounting.post`, GLOBAL); reject → captured again on the same record. The capturer never decides (409 SAME_USER) |

### Migrations (5434 only — not Neon)

`20261231510000` … `20261231510094` (warehouse gate, receiving, labels, floor, counts, movement bin, restock priority,
adjustment evidence, handover, team, firm, supplier invoices; auth `510091_auth_d78_profile`; notification
`510093_notification_d78_wms_categories`; CONCURRENTLY indexes `510041`, `510081`, `510082`).

### Deploy checklist

- `db:seed` for the new keys: `receiving.grn_approve`, `labels.reprint_approve`, `warehouse.bank_manage`, `accounting.verify`, `accounting.post`.
- `.env`: `WAREHOUSE_BANK_KEYS` / `WAREHOUSE_BANK_KID` (production needs its own key; rotate by adding a kid).
- Neon: inspect the failed row `20261231210200` first; D-72 … D-77 migrations are not on Neon either (see memory `neon-migration-state`).
- Admin panel: D-78 screens BUILT 2026-12-15 (`src/screens/defs/wmsV5.ts` + receiving / gate / counts / stock / returns / warehouse edits; `check:api` 0 unbound). Live browser check pending.

### Future (no data source yet)

Attendance (`shifts[].present`), quality `openIncidents` / `byCategory`, returns refund credit, carrier rates / rating,
driver licence / vehicle papers (logistics-service), vendor delivery of ASN reminders, posting supplier invoices into
vendor payables (D-77 settlement uses title events), TRANSFER notifications (no producer yet), notification frequency, SMS.

## D-84 Papers before the truck leaves (accounting step 2, built 2026-12-23)

**Invoice → IRN and e-way number → gate → sale and purchase in the books.** Settings under Order packing, per warehouse
except the cut-over time. With the defaults nothing changes.

| Setting                     | Default        | Meaning                                                                                                   |
| --------------------------- | -------------- | --------------------------------------------------------------------------------------------------------- |
| `fulfilment.invoiceAt`      | `CONFIRMATION` | `READY_TO_DISPATCH`: the invoice is issued from the packed lines, together with the accounting draft      |
| `fulfilment.monthEndCutoff` | `20:00`        | After it, on the last day of a month, nothing is invoiced by itself                                       |
| `fulfilment.titleCutoverAt` | empty          | Vendor stock allocated from this moment on is bought at dispatch when no rule says otherwise. One for all |
| `fulfilment.requireIrn`     | off            | A buyer with a GSTIN waits at the gate for the IRN                                                        |

- **Gate (`leaveBlock`):** no invoice, invoice of an earlier month, no accounting draft, e-way number missing above the
  limit, IRN missing. The reason shows on the shipment (`blockReason`). Trips, old trips, courier handover, transfer
  trips and vendor returns all check it.
- **IRN by hand:** `POST /fulfilment/shipments/:id/irn` (number, acknowledgement, signed QR text). order-service checks the
  QR against the invoice (409 `QR_MISMATCH`), keeps it for good and prints it on the PDF.
- **Changed lines:** the old invoice is voided by a credit note, a new one is issued, and the e-way number is asked again.
- **Month end (every 5 minutes):** on the last day from 23:30 each undispatched invoice is voided, dated that day. After
  midnight an invoice of an earlier month is voided in the new month and accounting books its GST in the old one.
  `GET /fulfilment/month-end` lists them, `POST /fulfilment/month-end/run` starts the job by hand.
- **Title trigger:** stored on each lot when it is allocated, so a later rule change does not touch goods on the road.
- **For accounting-service** (service token, not in Swagger): `/internal/wms/accounting/{dispatches,vendors,warehouses,month-end}`.

Migrations `20261231640000` to `20261231650001`. The database must have them before the new code runs.

## D-84 Returns, losses and vendor stock (accounting step 4, built 2026-12-24)

**The vendor is paid for a unit, or gets it back. Never both, never neither.** Until step 4 every returned unit took the
vendor's sale back, and a write-off by FarmX's fault paid the vendor a second time.

### Who bears a unit that comes back

The inspector grades each unit and says what happens to it. The vendor's money moves only then.

| Disposition                    | Who bears it                                      | Vendor's sale              | Stock afterwards                         |
| ------------------------------ | ------------------------------------------------- | -------------------------- | ---------------------------------------- |
| Restock (grade Resellable)     | Nobody                                            | Taken back                 | Vendor's own again, sellable             |
| Return to vendor               | Vendor                                            | Taken back                 | Vendor's own, leaves on a challan        |
| Disposal, the vendor bears it  | Vendor                                            | Taken back                 | Vendor's own until it is destroyed       |
| Disposal, FarmX or the carrier | FarmX or logistics                                | Stands: the vendor is paid | `LOSS_BOOKED`: ₹0, can only be destroyed |
| Grade Not eligible (no refund) | The customer: the sale stands                     | Stands                     | `LOSS_BOOKED`: ₹0, can only be destroyed |
| Hold                           | Open. An unpaid payable waits until it is decided | Waits                      | On hold                                  |

- **Suggested bearer** from the customer's reason: quality issue → vendor, damaged in transit → logistics, wrong item →
  FarmX; goods of a failed delivery → logistics. Everything else is chosen by the inspector. The choice is audited.
- `LOSS_BOOKED` ("Loss already booked (₹0)") is an owner type and part of the stock position's unique key, so these units
  never mix with good stock. Valuation and the average cost leave them out, their write-off is ₹0, and they cannot be
  restocked, moved, transferred or sent to the vendor.
- **The manual stock status change** no longer takes returned units or writes off vendor-owned stock (409 `USE_RETURN`,
  `USE_WRITE_OFF`): it would leave the vendor unpaid.

### Units that never arrive (loss cases, `LC-`)

One case per shipment, opened by the system: `SHORT` (delivered with fewer units, nothing came back) or `LOST` (a failed
delivery came back short). The receiver counts per lot when goods come back.

`OPEN` → say who bears it, with a reason (`SUBMITTED`) → an approver confirms (`CONFIRMED`, WRITE_OFF tier, GLOBAL) or
sends it back. Only the confirmation settles the vendor: FarmX or logistics → the sale stands and falls due; vendor → the
sale is taken back. Units that turn up come in as a return (`FOUND`). A case is `CANCELLED` when the delivery is
later confirmed in full.

| Method | Path (`/v1/wms` and `/v1/admin/wms`)     | Permission                                     |
| ------ | ---------------------------------------- | ---------------------------------------------- |
| GET    | `/returns/losses`, `/returns/losses/:id` | `returns.view`                                 |
| POST   | `/returns/losses/:id/submit`             | `returns.manage`                               |
| POST   | `/returns/losses/:id/confirm`, `/reject` | the approver key of the WRITE_OFF tier, GLOBAL |
| POST   | `/returns/losses/:id/found`              | `inventory.receive`                            |

A failed delivery is credited to the buyer for **all** units sent, also the lost ones. The open "delivery failed" exception
closes by itself when the goods come back on the shipment.

### Vendor stock: challan and six months

- Goods on sale or return must be back within **180 days of the vendor's challan** (`challanDate` on the position, from the
  receipt). Alert at day 150, hold and return draft at day 170. There is no extension: an ownership rule cannot be longer
  than 180 days and the vendor's day-180 choice has no "extend".
- A restocked unit keeps its first challan date, so it may be due at once.
- **Return to vendor:** vendor-owned goods leave on a delivery challan `RDC-2627-0001`, without a debit note: FarmX never
  bought them. FarmX-owned goods keep the debit note.
- **Numbers per financial year:** `DC-2627-0001`, `STI-2627-0001`, `RDC-2627-0001`.
- **Vendor charges:** only SOR storage. A write-off never charges the vendor: its goods are already gone.

### For accounting-service (service token, not in Swagger)

`GET /internal/wms/accounting/consignment` (vendor stock by batch, bin and challan date), `/consignment/totals` and
`/waiting?before=` (returned units and loss cases nobody decided, vendor stock corrected by a count).

Migrations `20261231700000` to `20261231700002` before the new code runs.

## D-84 FarmX's own goods for the books (accounting step 5, built 2026-12-24)

Feeds for accounting-service (service token, not in Swagger), in change order, only facts that are final:

| Feed under `/internal/wms/accounting` | Rows                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `/supplier-invoices`                  | Posted supplier invoices, per line whether FarmX owns the goods (vendor-owned lines are not a purchase) |
| `/debit-notes`                        | Approved debit notes for FarmX-owned goods                                                              |
| `/valuations`                         | Closing stock of a locked month                                                                         |
| `/transfer-invoices`                  | FarmX-owned stock moved to another GSTIN, once the goods have left                                      |
| `/stock-losses`                       | Written-off own stock, and what the logistics partner must pay for                                      |

- **The debit note** no longer has "not automated yet" (`ledgerPosting` is gone): once approved it reaches the books and the
  supplier's open bills. A debit note that vendor settlement takes from a payout is not used a second time.
- **A transfer document** can be cancelled only while the transfer is READY. Goods sent without a FarmX trip have no departure
  time, so once they are received the document stays too (409 `INVALID_STATE`).

Migrations `20261231720005` and `20261231720006` before the new code runs.
