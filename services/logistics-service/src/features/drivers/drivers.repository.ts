import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';
import type { DispatchDriverChangedV1, DispatchVehicleChangedV1 } from '@farmx/infra/events';

/** What the driver guard needs (one indexed read by userId). */
const ACTIVE_SELECT = {
  driverId: true,
  userId: true,
  warehouseId: true,
  defaultVehicleId: true,
  fleetStatus: true,
  deletedAt: true,
} as const;

export interface Eligibility {
  eligible: boolean;
  coldEligible: boolean;
  reasons: string[];
  validUntil: Date | null;
}

export interface LockedSubject {
  eligible: boolean;
  coldEligible: boolean;
  eligibilityReasons: string[];
  eligibilityValidUntil: Date | null;
  refrigerated: boolean;
  deletedAt: Date | null;
}

export type ProfileRow = Prisma.LgxDriverProfileGetPayload<object>;
export type VehicleRow = Prisma.LgxVehicleComplianceGetPayload<object>;

/** `logistics_driver_profiles` + `logistics_vehicle_compliance` (fleet projection + app data). */
export class DriversRepository {
  constructor(private readonly deps: { db: Database }) {}

  activeByUser(userId: string) {
    return this.deps.db.lgxDriverProfile.findUnique({ where: { userId }, select: ACTIVE_SELECT });
  }

  profile(driverId: string, tx?: Tx) {
    return (tx ?? this.deps.db).lgxDriverProfile.findUnique({ where: { driverId } });
  }

  profileByUser(tx: Tx, userId: string) {
    return tx.lgxDriverProfile.findUnique({ where: { userId } });
  }

  vehicle(vehicleId: string, tx?: Tx) {
    return (tx ?? this.deps.db).lgxVehicleCompliance.findUnique({ where: { vehicleId } });
  }

  vehiclesFacts(ids: readonly string[]): Promise<VehicleRow[]> {
    return this.deps.db.lgxVehicleCompliance.findMany({ where: { vehicleId: { in: [...ids] } } });
  }

  vehiclesByIds(ids: readonly string[]) {
    return this.deps.db.lgxVehicleCompliance.findMany({
      where: { vehicleId: { in: [...ids] } },
      select: { vehicleId: true, regNo: true },
    });
  }

  /**
   * Applies a fleet snapshot unless an equal or newer one was applied (`sourceVersion`).
   * Returns the row before the change, or `undefined` when the snapshot was stale.
   */
  async applyDriver(tx: Tx, s: DispatchDriverChangedV1): Promise<ProfileRow | null | undefined> {
    const prev = await tx.lgxDriverProfile.findUnique({ where: { driverId: s.driverId } });
    if (prev !== null && prev.sourceVersion >= s.version) return undefined;
    const data = {
      userId: s.userId,
      warehouseId: s.warehouseId,
      carrierId: s.carrierId,
      driverType: s.driverType,
      defaultVehicleId: s.defaultVehicleId,
      fleetStatus: s.status,
      sourceVersion: s.version,
      // A new app login for an anonymised profile starts a fresh, live profile.
      ...(prev?.deletedAt != null && s.userId !== null && s.userId !== prev.userId
        ? { deletedAt: null }
        : {}),
    };
    if (prev === null)
      await tx.lgxDriverProfile.create({ data: { driverId: s.driverId, ...data } });
    else
      await tx.lgxDriverProfile.update({
        where: { driverId: s.driverId },
        data: { ...data, version: { increment: 1 } },
      });
    return prev;
  }

  async applyVehicle(tx: Tx, s: DispatchVehicleChangedV1): Promise<VehicleRow | null | undefined> {
    const prev = await tx.lgxVehicleCompliance.findUnique({ where: { vehicleId: s.vehicleId } });
    if (prev !== null && prev.sourceVersion >= s.version) return undefined;
    const data = {
      regNo: s.regNo,
      warehouseId: s.warehouseId,
      carrierId: s.carrierId,
      vehicleClass: s.vehicleClass,
      refrigerated: s.refrigerated,
      fleetStatus: s.status,
      sourceVersion: s.version,
    };
    if (prev === null)
      await tx.lgxVehicleCompliance.create({ data: { vehicleId: s.vehicleId, ...data } });
    else
      await tx.lgxVehicleCompliance.update({
        where: { vehicleId: s.vehicleId },
        data: { ...data, version: { increment: 1 } },
      });
    return prev;
  }

  /**
   * Locks the driver / vehicle row for an eligibility recompute (FOR UPDATE), so two recomputes
   * of one subject run one after the other and the second reads the first one's documents.
   */
  async lockSubject(tx: Tx, type: 'DRIVER' | 'VEHICLE', id: string): Promise<LockedSubject | null> {
    const rows =
      type === 'DRIVER'
        ? await tx.$queryRaw<LockedSubject[]>`
            SELECT "eligible", "coldEligible", "eligibilityReasons", "eligibilityValidUntil",
                   false AS "refrigerated", "deletedAt"
              FROM "logistics_driver_profiles" WHERE "driverId" = ${id}::uuid FOR UPDATE`
        : await tx.$queryRaw<LockedSubject[]>`
            SELECT "eligible", "coldEligible", "eligibilityReasons", "eligibilityValidUntil",
                   "refrigerated", NULL::timestamp AS "deletedAt"
              FROM "logistics_vehicle_compliance" WHERE "vehicleId" = ${id}::uuid FOR UPDATE`;
    return rows[0] ?? null;
  }

  /** Stores a changed eligibility (`eligibilityVersion` + 1); returns the new version. */
  async saveDriverEligibility(tx: Tx, driverId: string, e: Eligibility): Promise<number> {
    const row = await tx.lgxDriverProfile.update({
      where: { driverId },
      data: {
        eligible: e.eligible,
        coldEligible: e.coldEligible,
        eligibilityReasons: e.reasons,
        eligibilityValidUntil: e.validUntil,
        eligibilityVersion: { increment: 1 },
      },
      select: { eligibilityVersion: true },
    });
    return row.eligibilityVersion;
  }

  async saveVehicleEligibility(tx: Tx, vehicleId: string, e: Eligibility): Promise<number> {
    const row = await tx.lgxVehicleCompliance.update({
      where: { vehicleId },
      data: {
        eligible: e.eligible,
        coldEligible: e.coldEligible,
        eligibilityReasons: e.reasons,
        eligibilityValidUntil: e.validUntil,
        eligibilityVersion: { increment: 1 },
      },
      select: { eligibilityVersion: true },
    });
    return row.eligibilityVersion;
  }

  updateProfile(tx: Tx, driverId: string, data: Prisma.LgxDriverProfileUpdateInput) {
    return tx.lgxDriverProfile.update({
      where: { driverId },
      data: { ...data, version: { increment: 1 } },
    });
  }

  /** Another live profile already holds this PAN (keyed HMAC). */
  async panTaken(panHash: string, exceptDriverId: string, tx?: Tx): Promise<boolean> {
    const row = await (tx ?? this.deps.db).lgxDriverProfile.findFirst({
      where: { panHash, deletedAt: null, NOT: { driverId: exceptDriverId } },
      select: { driverId: true },
    });
    return row !== null;
  }

  listProfiles(where: Prisma.LgxDriverProfileWhereInput, cursor: string | undefined, take: number) {
    return this.deps.db.lgxDriverProfile.findMany({
      where,
      orderBy: { driverId: 'asc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { driverId: cursor }, skip: 1 }),
    });
  }

  listVehicles(
    where: Prisma.LgxVehicleComplianceWhereInput,
    cursor: string | undefined,
    take: number,
  ) {
    return this.deps.db.lgxVehicleCompliance.findMany({
      where,
      orderBy: { vehicleId: 'asc' },
      take,
      ...(cursor === undefined ? {} : { cursor: { vehicleId: cursor }, skip: 1 }),
    });
  }

  /** Id pages for bulk eligibility recompute. */
  async driverIds(after: string | null, take: number): Promise<string[]> {
    const rows = await this.deps.db.lgxDriverProfile.findMany({
      where: after === null ? {} : { driverId: { gt: after } },
      orderBy: { driverId: 'asc' },
      take,
      select: { driverId: true },
    });
    return rows.map((r) => r.driverId);
  }

  async vehicleIds(after: string | null, take: number): Promise<string[]> {
    const rows = await this.deps.db.lgxVehicleCompliance.findMany({
      where: after === null ? {} : { vehicleId: { gt: after } },
      orderBy: { vehicleId: 'asc' },
      take,
      select: { vehicleId: true },
    });
    return rows.map((r) => r.vehicleId);
  }
}
