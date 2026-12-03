import type { Tx } from '@farmx/database';
import type {
  DispatchDriverChangedV1,
  DispatchTripChangeV1,
  DispatchTripChangedV1,
  DispatchVehicleChangedV1,
  LogisticsCustodyChangedV1,
  LogisticsEligibilityChangedV1,
  LogisticsTripResponseV1,
} from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';

import { type EventHandlerMap, emitWarehouseEvent } from '../../adapters/events.js';
import type { DriverRow, TripRow, VehicleRow } from './dispatch.repository.js';

/** D-67 fleet snapshots for logistics-service (ids and codes only, never names or phones). */
export const driverSnapshot = (d: DriverRow): DispatchDriverChangedV1 => ({
  driverId: d.id,
  userId: d.appUserId,
  warehouseId: d.warehouseId,
  carrierId: d.carrierId,
  driverType: d.driverType,
  defaultVehicleId: d.defaultVehicleId,
  status: d.status,
  version: d.version,
});

export const vehicleSnapshot = (v: VehicleRow): DispatchVehicleChangedV1 => ({
  vehicleId: v.id,
  regNo: v.regNo,
  warehouseId: v.warehouseId,
  carrierId: v.carrierId,
  vehicleClass: v.vehicleClass,
  refrigerated: v.refrigerated,
  status: v.status,
  version: v.version,
});

export const tripSnapshot = (
  t: TripRow,
  changes: DispatchTripChangeV1[],
): DispatchTripChangedV1 => ({
  tripId: t.id,
  tripNo: t.tripNo,
  warehouseId: t.warehouseId,
  type: t.type,
  status: t.status,
  driverId: t.driverId,
  vehicleId: t.vehicleId,
  assignmentVersion: t.assignmentVersion,
  changes,
  shipmentIds: t.shipments.map((s) => s.shipmentId),
  plannedDepartAt: t.plannedDepartAt?.toISOString() ?? null,
  departedAt: t.departedAt?.toISOString() ?? null,
  completedAt: t.completedAt?.toISOString() ?? null,
  version: t.version,
});

export const emitDriverChanged = (tx: Tx, d: DriverRow, correlationId: string) =>
  emitWarehouseEvent(tx, 'dispatch.driver_changed.v1', driverSnapshot(d), correlationId);

export const emitVehicleChanged = (tx: Tx, v: VehicleRow, correlationId: string) =>
  emitWarehouseEvent(tx, 'dispatch.vehicle_changed.v1', vehicleSnapshot(v), correlationId);

/**
 * logistics-service eligibility (documents) → driver / vehicle flags used by the trip guards.
 * The highest `version` wins, so a late or repeated event never rolls the flags back.
 */
export const createDispatchEventHandlers = ({
  dispatchRepository: repo,
  driverDispatch,
}: Pick<Cradle, 'dispatchRepository' | 'driverDispatch'>): EventHandlerMap => ({
  'logistics.eligibility_changed.v1': (e, tx) =>
    repo.applyEligibility(tx, e.data as LogisticsEligibilityChangedV1),
  // Pickup custody confirmed at the node → trip custody + assets ISSUED (stale after a reassign).
  'logistics.custody_changed.v1': (e, tx) =>
    driverDispatch.applyCustody(tx, e.data as LogisticsCustodyChangedV1),
  // The app driver accepted / declined (dispatch board); stale after a reassignment.
  'logistics.trip_response.v1': (e, tx) =>
    driverDispatch.applyResponse(tx, e.data as LogisticsTripResponseV1),
});
