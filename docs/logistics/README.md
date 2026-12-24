# Driver app and logistics back office (D-67)

logistics-service (:3018) runs the FarmX driver app: profile and documents, shifts, pickup and node-drop custody, deliveries, end of shift, earnings, bank and wallet. warehouse-service keeps the fleet master, trips, shipments, POD, restock transfers and the shipper / logger register. payment-service pays drivers through RazorpayX. Decisions: `docs/decisions.md` → D-67. Events: `docs/event-contracts.md`.

Gateway prefixes:

| Prefix                  | Who                                                           | Guard                             |
| ----------------------- | ------------------------------------------------------------- | --------------------------------- |
| `/v1/driver-app/*`      | Driver app (`LOGISTICS_PARTNER`, OTP login with `app=DRIVER`) | own data only                     |
| `/v1/logistics/*`       | Warehouse panel (supervisor, LOG, FLT)                        | scoped to the caller's warehouses |
| `/v1/admin/logistics/*` | Admin panel (LOG, finance, Super Admin)                       | GLOBAL grants                     |
| `/v1/admin/wms/*`       | Warehouse / admin panel (dispatch, assets, transfers)         | warehouse-service permissions     |

Driver-app writes take an `Idempotency-Key` (the app's event UUID; replays within 72 h return the first answer) and, for timed steps, `X-Device-Time` (clock skew correction).

Delivery fee, depots, margin report and go-live order (D-80): `docs/logistics/delivery-fee.md`.

## Screen → API

| Figma screen                                                    | API                                                                                                                                                                                  |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Login (OTP)                                                     | `POST /v1/auth/otp/send` · `/verify` with `app=DRIVER`                                                                                                                               |
| Home                                                            | `GET /driver-app/home` (shift, node, weather, counters, next pickup, route, deliveries, earnings) · `GET /driver-app/contacts`                                                       |
| Start Shift + location popup                                    | `GET /driver-app/shift/start-sheet` · `POST /driver-app/shifts` · `POST /driver-app/consents` · `GET /driver-app/shifts/current`                                                     |
| Trip accept / decline, Back at depot                            | `GET /driver-app/trips` · `POST /driver-app/trips/{tripId}/accept` · `/decline` · `/back-at-depot`                                                                                   |
| Pickup stepper (Scan → Condition → Temperature → Accept)        | `GET /driver-app/trips/{tripId}/custody` · `/scans` · `DELETE /scans/{packageId}` · `PUT /condition` · `POST /issues` · `/readings` · `/submit`                                      |
| Node drop (transfer truck)                                      | same steps under `/driver-app/trips/{tripId}/drops/{stopRef}/custody` (`stopRef` = destination warehouse)                                                                            |
| Route, live route, navigation                                   | `GET /driver-app/route` (farm stops + node drops) · `GET /driver-app/stops/{shipmentId}/navigation` · `POST /driver-app/pings`                                                       |
| Report a road issue (W18.07, D-75)                              | `POST /driver-app/issues` `{type BREAKDOWN\|ACCIDENT\|ROAD_BLOCK, tripId?, note?, lat?, lng?}` (`Idempotency-Key`) → trip exception; a repeat returns the open one (`created:false`) |
| Stop detail, Start, Arrive                                      | `GET /driver-app/stops/{shipmentId}` · `/contact` · `POST /start` · `/arrive`                                                                                                        |
| Handover (code → seals → photos → lines → cold check → confirm) | `POST /otp/verify` · `/otp/resend` · `PUT /handover/seals` · `/photos/{slot}` · `/lines` · `/temperature` · `GET /handover` · `POST /handover/confirm` · `GET /receipt`              |
| Request help                                                    | `POST /driver-app/stops/{shipmentId}/handover/request-override`                                                                                                                      |
| Cannot deliver                                                  | `GET /driver-app/failure-reasons` · `POST /stops/{shipmentId}/contact-attempts` · `/fail`                                                                                            |
| Scan tab                                                        | `GET /driver-app/scan/{code}`                                                                                                                                                        |
| My deliveries                                                   | `GET /driver-app/deliveries` · `/{shipmentId}`                                                                                                                                       |
| End Shift                                                       | `GET /driver-app/shifts/current/end-sheet` · `POST /returns/scan` · `POST /end`                                                                                                      |
| Wallet, chart, statements, Payout Breakdown                     | `GET /driver-app/wallet` · `/wallet/chart` · `/wallet/transactions` · `/wallet/statements/{id}`                                                                                      |
| Bank details                                                    | `GET /driver-app/bank` · `GET /driver-app/bank/ifsc/{code}` · `PUT /driver-app/bank`                                                                                                 |
| My Documents                                                    | `GET/POST /driver-app/documents` · `GET /driver-app/documents/{id}`                                                                                                                  |
| Profile                                                         | `GET/PATCH /driver-app/me`                                                                                                                                                           |
| Help & Support, FAQ, Privacy, Payout policy                     | support-service (`app=LOGISTICS`; legal kind `PAYOUT_POLICY`)                                                                                                                        |
| Notifications                                                   | notification-service inbox (`app=LOGISTICS`): new trip, documents, custody, statements, bank                                                                                         |

Back office (admin panel pages):

| Page                                                                                     | API                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drivers & Fleet → Driver Sign-ups                                                        | `/admin/logistics/drivers` (+ TDS exemption, projections resync)                                                                                                                                                                              |
| Permits                                                                                  | `/admin/logistics/documents` (approve / reject, four-eyes)                                                                                                                                                                                    |
| Vehicle Compliance · Driver Shifts · Vehicle Checklists                                  | `/admin/logistics/vehicles` · `/shifts` · `/checklist-templates`                                                                                                                                                                              |
| Fare Rates                                                                               | `/admin/logistics/rate-cards`                                                                                                                                                                                                                 |
| Driver Payouts · TDS Report                                                              | `/admin/logistics/statements` (approve, hold, release, reject, adjust, **Pay to** + **Mark paid**, retry payout) · `GET /admin/logistics/tds?month` (CSV)                                                                                     |
| Bank Changes                                                                             | `/admin/logistics/bank-accounts` (passbook check: photo + full number; approve — a change after 48 h — or reject)                                                                                                                             |
| Logistics → Pickups & Node Drops · Damage on the Way · Stops for LOG · Trips on the Road | `/admin/logistics/custody` · `/exceptions` · `/visits` + `/stops/{shipmentId}/override-deliver` · `/live`                                                                                                                                     |
| Cold-chain → Temperature Loggers                                                         | `/admin/wms/assets` (calibrations, status, move empties)                                                                                                                                                                                      |
| Dispatch trips                                                                           | `/admin/wms/dispatch/trips` + `POST /transfer-trips` + `/trips/{id}/asset-returns/confirm`                                                                                                                                                    |
| Dispatch trip → Cold chain tab (W18.12, D-75)                                            | `GET /admin/logistics/trips/{tripId}/cold-chain` (warehouse portal: `/v1/logistics/…`): readings of the trip's custody + visits, excursions, min / max, open exceptions; `logistics.consignment_view` at the trip's warehouse (404 elsewhere) |
| Stock transfers                                                                          | `/admin/wms/stock/transfers/{id}/packages` (boxes before the truck leaves)                                                                                                                                                                    |
| Settings → Driver App                                                                    | `/admin/logistics/settings/{key}` (documents, eligibility, shifts, custody, delivery, contacts, earnings, tds)                                                                                                                                |

## Operating paths

**Request help (no OTP).** The driver taps "Can not deliver · Request help" → the visit is AWAITING_OVERRIDE and the steps work without the code → on confirm the evidence is stored (OVERRIDE_PENDING) and LOG gets OTP_OVERRIDE_REQUESTED → the dispatcher calls the farmer → LOG uses **Deliver by override** (Stops for LOG) → warehouse needs a second person to approve → the stop becomes DELIVERED. LOG may instead tell the driver to fail or return the stop.

**Warehouse refuses a confirmed handover.** The confirm saga keeps the visit CONFIRMING while the warehouse is unreachable (the sync job retries; after 24 h DELIVERY_SYNC_STUCK). A refusal (hold, state) makes it SYNC_REJECTED with DELIVERY_SYNC_REJECTED: the goods may be with the farmer, so LOG resolves it with the same override or a return.

**End of shift.** Stops still syncing or waiting for LOG do not block. The trip completes in warehouse at once, or the sync job completes it when the last stop syncs. Shippers / loggers not returned raise ASSET_UNRETURNED; the warehouse confirms returns (still-ISSUED → LOST) and the loss is deducted (`assetLossPaise` of the trip's rate card).

**Earnings.** At shift end the day's statement is a DRAFT ("Calculating"). The hourly job settles it ≥ 6 h after the last shift, once every stop and trip is finished and the asset returns are confirmed (or 24 h passed). Paid km = trip GPS km (deadhead never paid), capped by the odometer. No rate card → ON_HOLD `NO_RATE_CARD` until one exists. Finance adjusts (another person approves), holds, rejects or approves ≤ 100 at once; TDS is final at approval (194C defaults per driver type: 1 % with a verified PAN, 20 % without, ₹30,000 single / ₹1,00,000 a year with catch-up; employees off). **Manual payouts (default, `earnings.payoutMode=MANUAL`, user decision 2026-12-04):** the driver only views the wallet; finance approves; the driver's **home warehouse** pays from the FarmX bank (transfer or UPI) and records it:

1. Releaser (`logistics.payout_release` at that warehouse; pool drivers: GLOBAL only) opens the APPROVED statement → `GET /v1/logistics/statements/{id}/payee` shows the driver's ACTIVE account in full (every view audited).
2. Pays from the bank, then `POST /v1/logistics/statements/{id}/mark-paid` `{ reference (UTR), method BANK_TRANSFER|UPI, paidOn, note }` → PAID; the driver gets the "paid" push and sees the reference.
3. Never by the person who approved or adjusted it (403 `SAME_PERSON`); only into an ACTIVE account, not while a change is pending (409 `BANK_NOT_VERIFIED` / `BANK_CHANGE_PENDING`); once (409 `INVALID_STATE`). The same two routes exist under `/v1/admin/logistics/` for head-office staff with a GLOBAL grant. The warehouse portal app uses `/v1/logistics/statements`, `/payee`, `/mark-paid`.

**Payment returned (D-84).** The bank sent a hand-made payment back: the releaser reports it on the PAID statement with the day, the reason and a proof (`POST …/statements/{id}/payment-returned`). **Another person**, never the reporter and Super Admin included, confirms it under Drivers & Fleet → Returned Payments (`/admin/logistics/payment-returns/{id}/approve`), and the statement is APPROVED again: it is paid with a **new UTR** (409 `REFERENCE_USED` otherwise). Rejected = the driver did get the money, the statement stays PAID. Each payment is a row of its own (`logistics_statement_payments`), so every attempt stays visible. While a return waits, the statement cannot change.

**For accounting-service** (service token, not in Swagger): `GET /internal/logistics/accounting/statements`, in change order, with TDS and every payment.

**RazorpayX payouts (`payoutMode=RAZORPAYX`):** approved statements go daily through RazorpayX to the ACTIVE account, one payout per attempt (`lgx-stmt:{id}:{attempt}`); failures raise PAYOUT_FAILED and can be retried; a low balance raises PAYOUT_QUEUED_LOW_BALANCE.

**Bank account.** Manual payouts: the driver must add a passbook / cheque photo; the account number / UPI id is stored **encrypted** (`LOGISTICS_PII_*`); the app shows only the last 4 digits. Finance opens Bank Changes, compares the photo with the full number (audited) and approves (VALIDATING → ACTIVE) or rejects. RazorpayX payouts: the number goes once to RazorpayX (penny drop + name match) and only the last 4 digits are kept. Either way a change cools down 48 h, needs finance approval, and payouts are held meanwhile; the driver gets a security notice. The passbook photo is deleted once the account is decided.

**Transfer truck.** The source dispatches the restock transfer (stock in transit), packs its boxes (shippers / loggers), and plans a TRANSFER trip (`POST /admin/wms/dispatch/transfer-trips`). Pickup custody at the source issues the boxes. At each destination the driver does the node-drop steps and the **destination** supervisor confirms; only then can that warehouse receive the transfer (`DROP_CUSTODY_REQUIRED` otherwise). On receipt the shippers / loggers move to the destination and go to cleaning; empties are sent back with **Send empties to a warehouse**. A sent-back drop is retried; shortages are recorded on receipt. Each confirmed drop is paid `perTransferDropPaise`.

**Road issue (D-75).** The driver reports BREAKDOWN (HIGH), ACCIDENT (CRITICAL) or ROAD_BLOCK (MEDIUM) on the active trip (or a named trip of theirs: 404 otherwise; 409 `NO_ACTIVE_TRIP` / `TRIP_NOT_RUNNING` once the trip is done). It opens one trip exception per type (`logistics.exception_raised.v1`, audit `trip.issue_reported`); repeats while it is open return the same exception. LOG resolves it on Damage on the Way.

## Deploy checklist

- D-84: migrations `20261231720000` and `20261231720002` before the new code runs. The first one also makes a payment row for every statement that is already paid.
- Migrations `20261231100000…20261231170100` (D-67) on the target DB (`pnpm db:deploy`), then `pnpm db:seed` (permission keys).
- logistics-service env: `LOGISTICS_PII_ENC_KEY` (base64, 32 bytes) and `LOGISTICS_PII_HMAC_KEY` (≥ 32 chars) are **required** with `APP_ENV=dev|prod` (empty values crash-loop the service), `PAYMENT_SERVICE_URL`, optional `WEATHER_ENABLED` / `WEATHER_API_URL`.
- Manual payouts (default) need **no RazorpayX account**: payment-service runs with `PAYOUT_PROVIDER=off` (the prod default). Give `logistics.payout_release` to the warehouse managers who pay and `logistics.statements_approve` to finance (different people).
- Only for RazorpayX payouts (`earnings.payoutMode=RAZORPAYX`): payment-service env `PAYOUT_PROVIDER=razorpayx`, `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER`, `RAZORPAYX_WEBHOOK_SECRET`; RazorpayX webhook → `https://<api host>/v1/webhooks/razorpayx`. Mock is refused in prod.
- Before real payouts: the CA confirms the `tds` setting per driver type.
- Publish the `PAYOUT_POLICY` legal page for app LOGISTICS (support admin).
