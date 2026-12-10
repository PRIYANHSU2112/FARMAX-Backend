import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

export const DISPATCH_AREA = 'Dispatch & trips';
export const BULK_AREA = 'Bulk & direct-to-farm';
export const WIZARD_AREA = 'Dispatch wizard & courier';
export const FLEET_AREA = 'Fleet operations (W18)';

const any = Joi.object().unknown(true);
const list = Joi.array().items(any);
const PAGED =
  'Keyset paging (`cursor`) or numbered `page` (offset ≤ 2,000; total exact up to 10,000).';

export const dispatchDocs = (aud: 'panel' | 'admin') => {
  const D = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, DISPATCH_AREA, s, p, o);
  const B = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, BULK_AREA, s, p, o);
  const W = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, WIZARD_AREA, s, p, o);
  const F = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, FLEET_AREA, s, p, o);
  return {
    // ── D-75 W18 fleet ──
    fleetSummary: F('Fleet dashboard KPIs (W18.01)', 'fulfilment.view', {
      data: any,
      description:
        'Vehicles (home warehouse + shared pool): available (ACTIVE, on no open trip, no service in progress), on a trip, in service, services due within 3 days; open trips (PLANNED / LOADING / DEPARTED) at the warehouse; delayed trips (departed past the ETA, or not departed past the planned time); utilisation % = vehicles on an open trip ÷ ACTIVE vehicles.',
    }),
    fleetBoard: F('Fleet board (W18.01)', 'fulfilment.view', {
      paginated: true,
      data: list,
      meta: PAGE_META,
      description:
        'One row per vehicle: driver (the open trip’s, else the default driver), open trip, `status` AVAILABLE · ASSIGNED (PLANNED trip) · LOADING · EN_ROUTE · DELAYED · IN_SERVICE · INACTIVE, next service due. Filters: vehicle class, status, reg no. Keyset paging by reg no (`cursor`).',
    }),
    loadPlan: F('Load plan (W18.04)', 'fulfilment.view', {
      data: any,
      errors: [404],
      description:
        'Weight (planned kg of the shipments) and volume (outer L×W×H of the sized boxes; `unsizedPackages` not counted) against the vehicle, cold kg against the cold compartment, cold vs ambient boxes, per-shipment boxes. `issues` = OVER_CAPACITY · OVER_VOLUME · OVER_COLD_CAPACITY · VEHICLE_NOT_COLD · VEHICLE_NOT_ACTIVE. `assignmentVersion` = the snapshot to confirm (same as the checklist); `confirmation.current` false = the trip changed after it.',
    }),
    loadPlanConfirm: F('Confirm the load plan', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      requestExample: { assignmentVersion: 1840220153 },
      description:
        '409 VEHICLE_MISSING · LOAD_PLAN_ISSUES (`details.issues`) · ASSIGNMENT_CHANGED (read again) · TRIP_LOCKED (departed).',
    }),
    routeUpdate: F('Reorder stops / set the ETA (W18.05)', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      requestExample: { sequence: [1, 0, 2], expectedVersion: 7 },
      description:
        '`sequence` = the current stop indexes (0-based, from the route read) in the new order, every stop once (422 otherwise); only before departure (409 TRIP_LOCKED). The drop order of the shipments follows. `etaAt` until the trip is completed. `expectedVersion` = the trip version (409 VERSION_CONFLICT). The driver app gets the new order (`dispatch.trip_changed.v1`). Route optimisation is Future (no maps provider).',
    }),
    closure: F('Trip closure & reconciliation (W18.09)', 'fulfilment.view', {
      data: any,
      errors: [404],
      description:
        'Boxes and shipments: loaded (boxes scanned onto this trip; all boxes when the trip had no staff scan-out), delivered, failed, returned (failed with a REATTEMPT / RETURN decision, back at the warehouse, or on a later leg), pending, difference = loaded − delivered − returned. `needsNote` = closing needs `closureNote`. Lines per shipment with leg, status, outcome, decision.',
    }),
    costs: F('Trip running cost (W18.10)', 'fulfilment.view', {
      data: any,
      errors: [404],
      description:
        'Lines (paise; VOID lines kept with who / why) and ACTIVE totals per type: FUEL, TOLL, MAINTENANCE, OTHER; `stops` = deliveries on the trip.',
    }),
    costsAdd: F('Save running costs', 'logistics.fleet_manage', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      requestExample: {
        items: [
          { type: 'FUEL', amountPaise: 320000, note: 'HP pump, Eluru' },
          { type: 'TOLL', amountPaise: 45000 },
          { type: 'MAINTENANCE', amountPaise: 35000, note: 'Tyre puncture' },
        ],
      },
      description:
        'Up to 20 lines in one transaction, any trip status. Amounts never change: a wrong line is voided and entered again (the database refuses edits and deletes). Needs `Idempotency-Key` (a replay returns the first answer; the same key with another body → 422).',
    }),
    costVoid: F('Void a running cost line', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422],
      requestExample: { reason: 'Entered twice' },
      description:
        'Reason required; audited. 409 ALREADY_VOID (also the loser of two voids at once).',
    }),
    runningCost: F('Fleet running cost', 'fulfilment.view', {
      data: any,
      errors: [422],
      description:
        'ACTIVE cost lines entered in an IST date range (default: this month to today; 422 BAD_RANGE / RANGE_TOO_LONG over 366 days): totals per type (paise), trips covered, and per vehicle (highest first). Cost per km is Future.',
    }),
    maintenance: F('Vehicle services (W18.11)', 'fulfilment.view', {
      paginated: true,
      data: list,
      meta: PAGE_META,
      description:
        'SRV- services of the warehouse’s vehicles and the shared pool, by due date. Filters: status, vehicle, due before. `overdue` = SCHEDULED and due before today (IST). Keyset paging (`cursor`).',
    }),
    vehicleMaintenance: F('Vehicle maintenance (W18.11)', 'fulfilment.view', {
      data: any,
      errors: [404],
      description:
        'Next service due, service in progress, open trip, the last 50 services. Insurance and fitness dates are logistics-service vehicle documents (`GET /logistics/documents?ownerType=VEHICLE&ownerId=`).',
    }),
    serviceCreate: F('Schedule a service', 'logistics.fleet_manage', {
      status: 201,
      data: any,
      errors: [404, 422],
      requestExample: { type: 'SERVICE', dueDate: '2026-12-26', note: '20,000 km service' },
      description:
        'SRV-YYMM-####, due today or later (IST). The scheduler is reminded the day before at 09:00 (`warehouse.user_notice.v1`, MAINTENANCE_DUE); the MAINTENANCE_DUE alert shows it 3 days ahead (HIGH and notified once overdue). Needs `Idempotency-Key`.',
    }),
    serviceStart: F('Start a service', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422],
      requestExample: { expectedVersion: 0 },
      description:
        'SCHEDULED → IN_PROGRESS; the vehicle goes to MAINTENANCE (no new trip can take it). 409 VEHICLE_ON_TRIP (on a PLANNED / LOADING / DEPARTED trip; a trip and a service start never both pass) · ALREADY_IN_SERVICE · INVALID_STATE · VERSION_CONFLICT.',
    }),
    serviceComplete: F('Complete a service', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422],
      requestExample: { costPaise: 850000, note: 'Oil + filters', expectedVersion: 1 },
      description:
        'IN_PROGRESS → DONE with the cost (paise); the vehicle goes back to ACTIVE. 409 INVALID_STATE · VERSION_CONFLICT.',
    }),
    serviceCancel: F('Cancel a service', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422],
      requestExample: { reason: 'Moved to next month', expectedVersion: 0 },
      description:
        'SCHEDULED or IN_PROGRESS → CANCELLED (reason, audited); a vehicle in MAINTENANCE goes back to ACTIVE.',
    }),
    // ── D-75 W11 dispatch wizard ──
    board: W('Dispatch board (W11.01)', 'fulfilment.view', {
      paginated: true,
      data: list,
      meta: PAGE_META,
      description:
        'Shipment rows per tab: `ready` = READY_TO_DISPATCH or a failed delivery with a re-delivery slot, on no open trip · `assigned` = on a PLANNED / LOADING trip · `in_transit` = DISPATCHED / OUT_FOR_DELIVERY · `completed` = DELIVERED / FULFILLED / RETURNED_TO_WAREHOUSE. Each row: e-way bill required / entered, invoice no, QC, re-delivery slot, latest trip (leg, vehicle, driver, window). Keyset paging (`cursor`).',
    }),
    boardKpis: W('Dispatch KPIs (07 overview / W11.01)', 'fulfilment.view', {
      data: any,
      description:
        'Ready to dispatch, re-delivery holds, vehicles scheduled (PLANNED + LOADING trips), trips / shipments in transit, failed deliveries, e-way bills required vs entered, on-time delivery % (last 7 IST days) and the document pipeline of the ready shipments (invoice, packing & QC, e-way bill, delivery note).',
    }),
    activity: W('Dispatch activity feed', 'fulfilment.view', {
      data: list,
      description:
        'Latest shipment events of the last 2 days in the dispatch stages (staged, dispatched, out for delivery, delivered, failed, returned), notes (documents, notify) included.',
    }),
    readiness: W('Order dispatch details (W11.02)', 'fulfilment.view', {
      data: any,
      errors: [404],
      description:
        'One composed read: customer (phone masked), destination, lines, packages (total / verified / loaded), prepaid payment, QA release, packing & QC, invoice (matches the packed lines?), e-way bill / LR copy / references, delivery note PDF path, delivery attempts, re-delivery slot, tracking link (masked), current trip + every leg.',
    }),
    fitCheck: W('Fit check (W11.03, read only)', 'fulfilment.view', {
      data: any,
      errors: [404, 422],
      description:
        'Shipments vs a vehicle / driver / carrier before planning: capacity, cold chain (refrigerated vehicle, cold-capable carrier), carrier routes, status, home warehouse, app-driver documents, busy on another trip. `ok` = no issue; `totals` = kg, capacity, utilisation %.',
    }),
    checklist: W('Dispatch checklist (W11.05)', 'fulfilment.view', {
      data: any,
      errors: [404],
      description:
        'Items: PAYMENT (prepaid confirmed) · QA_RELEASE (no hold) · PACKING_QC (QC passed) · INVOICE (shown only: re-issued at depart when the packed lines changed) · EWAY_BILL (value over the threshold: an ACTIVE reference valid until departure + route transit) · FIT. `assignmentVersion` = the shipments + vehicle + driver + carrier this read is for; send it back to confirm. `confirmation.current` false = the trip changed after the confirmation.',
    }),
    checklistConfirm: W('Confirm the checklist', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description:
        '409 CHECKLIST_FAILED (`details.items`) · ASSIGNMENT_CHANGED (the trip changed since the read: read again) · TRIP_LOCKED. Trips made after D-75 (`flowVersion` 1) depart only with a confirmation for their current assignment.',
    }),
    scanOut: W('Scan-out state (W11.06)', 'fulfilment.view', {
      data: any,
      errors: [404],
      description:
        '`mode` STAFF_SCAN (driver without the app: staff scan every box, the driver signs) or APP_CUSTODY (the app driver confirms the pickup custody in the app, D-67). Per shipment: boxes loaded here / on another truck (a shipment split over two trucks: the last truck to leave needs every box loaded somewhere). `ready` = depart may go.',
    }),
    scan: W('Scan a box onto the truck', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description:
        'Package label (SHP-…-01). 409 NOT_ON_TRIP · UNKNOWN_PACKAGE · ALREADY_LOADED · LOADED_ON_OTHER_TRIP · APP_DRIVER_CUSTODY · TRANSFER_TRIP · TRIP_LOCKED. Every scan (refusals too) is in the scan log. A new box after the driver signed clears the signature. 300 per minute.',
    }),
    acknowledge: W('Driver signs for the load', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description:
        'Drivers without the app, after every box is scanned out (409 SCAN_OUT_INCOMPLETE). `name` = as signed (default: the trip driver). 409 APP_DRIVER_CUSTODY / DRIVER_MISSING.',
    }),
    gateEntry: W('Link the truck gate entry (W11.12)', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description:
        'A gate entry of purpose DISPATCH_TRIP (gate-in by the gate module) at the same warehouse, same truck (409 VEHICLE_MISMATCH). Its weighments show on the trip weighbridge; its outward pass and exit are refused until the trip departs (TRIP_NOT_DEPARTED). Idempotent for the same entry; 409 TRIP_LINKED / ENTRY_LINKED / NOT_DISPATCH_ENTRY / ENTRY_CLOSED.',
    }),
    couriers: W('Courier consignments (W11.11)', 'fulfilment.view', {
      paginated: true,
      data: list,
      meta: PAGE_META,
      description:
        'Master AWB, courier, status BOOKED · HANDED_OVER · CANCELLED, pieces (box, label code, box AWB, scanned at). Keyset paging (`cursor` = last id).',
    }),
    courier: W('Courier consignment', 'fulfilment.view', { data: any, errors: [404] }),
    courierCreate: W('Book a courier (AWB)', 'logistics.dispatch_assign', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description:
        'A READY_TO_DISPATCH shipment on no trip. One master AWB (unique per courier) + optional box AWBs; every package becomes a piece. Receipt photo as a media token. 409 NOT_READY · ON_TRIP · CONSIGNMENT_EXISTS · DUPLICATE_AWB · NO_PACKAGES · 422 NOT_COURIER · UNKNOWN_BOX. Optional Idempotency-Key.',
    }),
    courierHandover: W('Hand over to the courier', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422, 503],
      description:
        'Codes = the master AWB (one-package consignment only), box AWBs or package labels: every package exactly once (422 HANDOVER_INCOMPLETE with `issues` and `missingBoxes`). Then the gate-out saga: GST invoice issued / replayed outside the transaction, shipment → DISPATCHED (tracking link created). Delivery: the deliver-override with the courier POD.',
    }),
    courierCancel: W('Cancel a courier booking', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description: 'BOOKED only (409 INVALID_STATE after handover). Reason required.',
    }),
    routes: D('Route master', 'fulfilment.view', {
      data: list,
      description:
        'Named routes ("Route #8 – South Corridor") with PIN list, districts, corridor and stops; a shipment gets the route whose PIN list holds its delivery PIN on release.',
    }),
    routeCreate: D('Create route', 'logistics.fleet_manage', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
    }),
    routePatch: D('Update route', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422],
      description: IF_VERSION,
    }),
    carriers: D('Carriers', 'fulfilment.view', {
      data: list,
      description: 'Own fleet and 3PL partners.',
    }),
    carrierCreate: D('Create carrier', 'logistics.fleet_manage', {
      status: 201,
      data: any,
      errors: [422],
    }),
    carrierPatch: D('Update carrier', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422],
      description: IF_VERSION,
    }),
    vehicles: D('Vehicles', 'fulfilment.view', {
      data: list,
      description:
        '`available=1` = active and not on a running trip. D-75 W18.02: `availability` ON_TRIP · IN_SERVICE · AVAILABLE · INACTIVE, `nextServiceDue`, volume (`capacityM3`), cold compartment (`coldCapacityKg`, `coldMinC`–`coldMaxC` °C), make, model, fuel. Insurance / fitness dates: logistics-service vehicle documents.',
    }),
    vehicleCreate: D('Create vehicle', 'logistics.fleet_manage', {
      status: 201,
      data: any,
      errors: [409, 422],
      description:
        '409 DUPLICATE_REG_NO. `warehouseId` null = shared pool (any warehouse may assign).',
    }),
    vehiclePatch: D('Update vehicle', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422],
      description:
        IF_VERSION +
        ' D-67: a vehicle on an active trip keeps its home warehouse (409 VEHICLE_BUSY); moving it needs logistics.fleet_manage at both warehouses.',
    }),
    drivers: D('Drivers', 'fulfilment.view', {
      data: list,
      description:
        'Home-warehouse drivers plus the shared pool (`warehouseId` null). `appUserId` set = the driver uses the driver app (D-67; one driver per login); the legacy `userId` staff link is unrelated; 3PL drivers without it use trip links. `eligible` / `coldEligible` / `eligibilityReasons` come from logistics-service documents and gate trips of app drivers only. D-75 W18.03: `availability` ON_TRIP · AVAILABLE · OFF, `defaultVehicleRegNo`; `performanceScore` is null (Future: no score source).',
    }),
    driverCreate: D('Create driver', 'logistics.fleet_manage', {
      status: 201,
      data: any,
      errors: [404, 409, 422, 503],
      description:
        'D-67: `appAccess: true` also creates the driver-app login (phone OTP, E.164; 10-digit numbers get +91). 409 PHONE_IN_USE = the phone belongs to another FarmX account (a farmer, staff …): the driver needs their own number. `driverType` EMPLOYEE · PARTNER · THREE_PL. `defaultVehicleId` must be at the same warehouse or in the pool (422 VEHICLE_OTHER_WAREHOUSE).',
    }),
    driverPatch: D('Update driver', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 422, 503],
      description:
        IF_VERSION +
        ' D-67: status INACTIVE / MAINTENANCE suspends the app login and ends its sessions (ACTIVE re-activates it); a driver on an active trip neither moves nor stops (409 DRIVER_BUSY); the phone of an app driver cannot change here (409 PHONE_LOCKED).',
    }),
    driverAppAccess: D('Give app access (driver app login)', 'logistics.fleet_manage', {
      data: any,
      errors: [404, 409, 503],
      description:
        'D-67: creates (or links) the LOGISTICS_PARTNER login for an existing driver; the driver then signs in to the driver app with a phone OTP. Idempotent (already linked → the driver as is). 409 PHONE_IN_USE when the phone belongs to another FarmX account.',
    }),
    tripCreate: D('Plan a trip', 'logistics.dispatch_assign', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description:
        'Shipments of one warehouse (allocated … ready), vehicle (capacity check), driver, carrier, route / stops, dock door, planned departure. One consignment may ride several trucks (many-to-many). D-75: delivery window (windowStart / windowEnd); a failed delivery with a re-delivery slot (REATTEMPT) joins as the next leg (409 NO_REDELIVERY_SLOT / ON_ANOTHER_TRIP) and its boxes are scanned out again; new trips have flowVersion 1 (checklist + scan-out gates at depart). 409 VEHICLE_BUSY / DRIVER_BUSY.',
    }),
    transferTripCreate: D('Plan a transfer truck', 'logistics.dispatch_assign', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description:
        "D-67 Phase 7: a TRANSFER trip (mother warehouse → depots) carrying dispatched restock transfers of this warehouse that are on no other trip (422 lists the others). One node drop per destination; the pickup custody scans the transfers' boxes, and with an app driver each destination supervisor confirms the node drop before the transfer can be received (409 `DROP_CUSTODY_REQUIRED` on receive). Cancelling the trip frees its transfers for another truck.",
    }),
    trips: D('Trips', 'fulfilment.view', {
      paginated: true,
      data: list,
      meta: PAGE_META,
      description: `Filters: status, type (BULK = W3.19 dispatch plan), vehicle, trip no. ${PAGED}`,
    }),
    trip: D('Trip detail', 'fulfilment.view', {
      data: any,
      description:
        'D-75 W11.07: steps[] (ASSIGN, SCHEDULE, CHECKLIST, SCAN_OUT, CONFIRM; null for trips made before D-75), blockers[] (what still stops depart) and assignmentVersion (send it to checklist/confirm). Shipments carry their leg.',
    }),
    tripShipments: D('Add shipments to a trip', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
    }),
    tripShipmentRemove: D('Remove a shipment from a trip', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409],
    }),
    loading: D('Gate-in / loading progress', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
    }),
    weigh: D('Record weighbridge (manual)', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description:
        'Gross − tare = net; verified when within weighTolerancePct of the loaded / planned payload ("Net: 30.12 T Verified"). Slip as a media receipt.',
    }),
    weighView: D('Weighbridge slip', 'fulfilment.view', {
      data: any,
      description:
        'D-75 W11.12: gateEntry = the linked gate entry (DISPATCH_TRIP) with its weighments, or null.',
    }),
    weighRecent: D('Weighbridge recent', 'fulfilment.view', {
      data: list,
      description: 'Live device integration is not built (`modules.liveWeighbridge`).',
    }),
    depart: D('Depart (gate-out)', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 503],
      description:
        'D-75 (trips with flowVersion 1): every blocking checklist item holds (409 CHECKLIST_FAILED), the checklist is confirmed for the current assignment (409 CHECKLIST_NOT_CONFIRMED) and the load is scanned out with the driver signature (409 SCAN_OUT_INCOMPLETE / DRIVER_ACK_MISSING) or, for an app driver, the pickup custody is ACCEPTED; re-delivery legs and the second truck of a split shipment dispatch nothing again. Every shipment must be READY_TO_DISPATCH and not on hold. **D-61: no goods leave without a GST invoice** — step 1 issues (or replays) each shipment’s tax invoice at order-service (idempotent per shipment + packed lines; a shipment whose packed lines changed gets its old invoice voided by a credit note and a new one), step 2 dispatches and re-checks the invoiced lines under the shipment lock. Each → DISPATCHED: packed lots leave, `shipment.dispatched.v1` (one dispatchId) makes inventory issue the reservation line once. The response adds `invoices[]` (`invoiceNo`, `grandTotal`, `replacedInvoiceNo`, `ewayBillRequired` when the value is above the e-way bill threshold — warning only). 409 NOT_READY / ON_HOLD / VEHICLE_OR_DRIVER_MISSING / TRIP_LOCKED / **INVOICE_BLOCKED** (order-service refused: `details.invoice.issues`) / **INVOICE_STALE** (lines changed between steps: depart again) · 503 INVOICE_UNAVAILABLE (nothing departed; retry).',
    }),
    complete: D('Complete trip (W18.09 close)', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      requestExample: { closureNote: '2 boxes held at the depot for tomorrow' },
      description:
        'DEPARTED → COMPLETED. When the closure read shows a difference (boxes or shipments) the body needs `closureNote` (422 CLOSURE_NOTE_REQUIRED with the counts). Late PODs still work for 12 h through the 3PL link.',
    }),
    cancel: D('Cancel trip (before departure)', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
    }),
    assetReturns: D('Confirm the asset returns of a trip', 'logistics.assets_manage', {
      data: any,
      errors: [404, 409, 422],
      description:
        'D-67 end of day: shippers / loggers of the trip that the driver did not return become LOST (audited, reason); `dispatch.trip_assets_reconciled.v1` lets logistics deduct them (Phase 6). Returned ones wait for cleaning.',
    }),
    reassign: D('Reassign vehicle / driver', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description: 'Reason required; audited.',
    }),
    ping: D('Update tracking (ping)', 'logistics.consignment_view', {
      data: any,
      errors: [404, 409, 422],
      description:
        'Stored at most once per pingMinIntervalSec (30 s) per trip; the trip keeps the latest position either way. batteryPct = device battery (D-75 W11.08). 60 per minute.',
    }),
    route: D('Trip route (stops + breadcrumb)', 'fulfilment.view', {
      data: any,
      description:
        'Stops with PASSED / NEXT / UPCOMING and, per shipment stop, the D-75 W18.08 `outcome` (DELIVERED · FAILED · PENDING); GPS breadcrumb of the last 24 h.',
    }),
    tracking: D('Trip live tracking', 'fulfilment.view', {
      data: any,
      description:
        'Speed, km left, position, ping age, network, device battery %, next milestone (next stop not passed) + ETA.',
    }),
    dispatched: D('Dispatched orders (W3.08 list)', 'fulfilment.view', {
      paginated: true,
      data: list,
      meta: PAGE_META,
      description: PAGED,
    }),
    summary: D('Dispatched order: top strip', 'fulfilment.view', {
      data: any,
      description: 'Bay, gross weight, transit status / ETA, destination.',
    }),
    vehicle: D('Dispatched order: partner & vehicle', 'fulfilment.view', { data: any }),
    shipTracking: D('Dispatched order: live tracking', 'fulfilment.view', { data: any }),
    info: D('Dispatched order: dispatch info + route path', 'fulfilment.view', {
      data: any,
      description:
        'Assigned time, gate-out on time, ETA, consignment status, corridor, stops with PASSED / NEXT / UPCOMING.',
    }),
    bulkKpis: B('Bulk KPIs + tabs', 'fulfilment.view', {
      data: any,
      description:
        'Active consignments (payload ≥ bulkMinKg), direct-to-farm (from the mother warehouse), new today, ready, in transit, vehicles, trips active / loading. RFID / Fastag are `modules` flags.',
    }),
    bulkOrders: B('Bulk / direct-to-farm consignments', 'fulfilment.view', {
      paginated: true,
      data: list,
      meta: PAGE_META,
      description: `Consignment BLK-…, customer, tonnes, slot (dock door) or "Unscheduled", trucks ("Truck 2: awaiting driver"). ${PAGED}`,
    }),
    bays: B('Heavy bay utilisation', 'fulfilment.view', {
      data: any,
      description:
        'Dock doors with equipment (hopper / conveyor / scale / weighbridge), current loading %, queue of planned trips, avg turnaround (gate-in → gate-out, 7 days).',
    }),
    corridors: B('Corridor map', 'fulfilment.view', { data: list }),
    bulkCsv: B('Export bulk manifest (CSV)', 'fulfilment.view', {
      description: 'Streamed; 5 per minute.',
    }),
  };
};
