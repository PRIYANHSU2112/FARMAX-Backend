-- D-75 P5 fleet (W18): vehicle volume / cold compartment / make / model / fuel, trip load-plan confirmation +
-- closure note, trip running costs (paise, void only) and vehicle services (SRV-). New tables carry their indexes.

CREATE TYPE "WmsFuelType" AS ENUM ('DIESEL', 'PETROL', 'CNG', 'ELECTRIC');

CREATE TYPE "WmsTripCostType" AS ENUM ('FUEL', 'TOLL', 'MAINTENANCE', 'OTHER');

CREATE TYPE "WmsTripCostStatus" AS ENUM ('ACTIVE', 'VOID');

CREATE TYPE "WmsVehicleServiceType" AS ENUM ('SERVICE', 'REPAIR', 'INSPECTION', 'OTHER');

CREATE TYPE "WmsVehicleServiceStatus" AS ENUM ('SCHEDULED', 'IN_PROGRESS', 'DONE', 'CANCELLED');

ALTER TABLE "warehouse_dispatch_trips" ADD COLUMN     "closureNote" VARCHAR(500),
ADD COLUMN     "loadPlanAssignmentVersion" INTEGER,
ADD COLUMN     "loadPlanConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "loadPlanConfirmedBy" UUID;

-- AlterTable
ALTER TABLE "warehouse_dispatch_vehicles" ADD COLUMN     "capacityM3" DECIMAL(8,2),
ADD COLUMN     "coldCapacityKg" DECIMAL(10,2),
ADD COLUMN     "coldMaxC" DECIMAL(4,1),
ADD COLUMN     "coldMinC" DECIMAL(4,1),
ADD COLUMN     "fuelType" "WmsFuelType",
ADD COLUMN     "make" VARCHAR(40),
ADD COLUMN     "model" VARCHAR(60);

-- CreateTable
CREATE TABLE "warehouse_dispatch_trip_costs" (
    "id" UUID NOT NULL,
    "tripId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vehicleId" UUID,
    "type" "WmsTripCostType" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "note" VARCHAR(300),
    "status" "WmsTripCostStatus" NOT NULL DEFAULT 'ACTIVE',
    "voidedAt" TIMESTAMP(3),
    "voidedBy" UUID,
    "voidReason" VARCHAR(500),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_dispatch_trip_costs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_vehicle_services" (
    "id" UUID NOT NULL,
    "serviceNo" VARCHAR(20) NOT NULL,
    "vehicleId" UUID NOT NULL,
    "warehouseId" UUID,
    "type" "WmsVehicleServiceType" NOT NULL,
    "status" "WmsVehicleServiceStatus" NOT NULL DEFAULT 'SCHEDULED',
    "dueDate" DATE NOT NULL,
    "note" VARCHAR(500),
    "costPaise" BIGINT,
    "startedAt" TIMESTAMP(3),
    "startedBy" UUID,
    "completedAt" TIMESTAMP(3),
    "completedBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_vehicle_services_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "warehouse_dispatch_trip_costs_tripId_idx" ON "warehouse_dispatch_trip_costs"("tripId");

-- CreateIndex
CREATE INDEX "warehouse_dispatch_trip_costs_vehicleId_createdAt_idx" ON "warehouse_dispatch_trip_costs"("vehicleId", "createdAt");

-- CreateIndex
CREATE INDEX "warehouse_dispatch_trip_costs_warehouseId_createdAt_idx" ON "warehouse_dispatch_trip_costs"("warehouseId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_vehicle_services_serviceNo_key" ON "warehouse_vehicle_services"("serviceNo");

-- CreateIndex
CREATE INDEX "warehouse_vehicle_services_warehouseId_status_dueDate_idx" ON "warehouse_vehicle_services"("warehouseId", "status", "dueDate");

-- CreateIndex
CREATE INDEX "warehouse_vehicle_services_vehicleId_dueDate_idx" ON "warehouse_vehicle_services"("vehicleId", "dueDate");

-- CreateIndex

-- One IN_PROGRESS service per vehicle (start / start race).
CREATE UNIQUE INDEX "warehouse_vehicle_services_in_progress_key" ON "warehouse_vehicle_services"("vehicleId") WHERE "status" = 'IN_PROGRESS';

-- Money is never edited: a cost row only goes ACTIVE → VOID (who / when / why); no delete, no truncate.
CREATE FUNCTION warehouse_trip_costs_void_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'warehouse_dispatch_trip_costs rows are never deleted';
  END IF;
  IF OLD."status" <> 'ACTIVE' OR NEW."status" <> 'VOID'
     OR NEW."amountPaise" <> OLD."amountPaise" OR NEW."type" <> OLD."type"
     OR NEW."tripId" <> OLD."tripId" OR NEW."warehouseId" <> OLD."warehouseId"
     OR NEW."vehicleId" IS DISTINCT FROM OLD."vehicleId" OR NEW."note" IS DISTINCT FROM OLD."note"
     OR NEW."createdBy" <> OLD."createdBy" OR NEW."createdAt" <> OLD."createdAt"
     OR NEW."voidedAt" IS NULL OR NEW."voidedBy" IS NULL OR NEW."voidReason" IS NULL THEN
    RAISE EXCEPTION 'warehouse_dispatch_trip_costs: only ACTIVE → VOID with voidedAt / voidedBy / voidReason';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "warehouse_dispatch_trip_costs_void_only" BEFORE UPDATE OR DELETE ON "warehouse_dispatch_trip_costs"
  FOR EACH ROW EXECUTE FUNCTION warehouse_trip_costs_void_only();
CREATE TRIGGER "warehouse_dispatch_trip_costs_no_truncate" BEFORE TRUNCATE ON "warehouse_dispatch_trip_costs"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_mutation();
