-- D-67 Phase 2: driver shifts + start checklist templates; the driver's trip answer (logistics copy
-- and warehouse copy); GPS accuracy on trip pings.

-- CreateEnum
CREATE TYPE "LgxShiftStatus" AS ENUM ('OPEN', 'CLOSED', 'AUTO_CLOSED');

-- AlterTable
ALTER TABLE "logistics_trip_views"
  ADD COLUMN "declineReason" VARCHAR(300),
  ADD COLUMN "driverResponse" VARCHAR(10),
  ADD COLUMN "driverResponseAt" TIMESTAMP(3);

ALTER TABLE "warehouse_dispatch_trip_pings" ADD COLUMN "accuracyM" INTEGER;

ALTER TABLE "warehouse_dispatch_trips"
  ADD COLUMN "driverResponse" VARCHAR(10),
  ADD COLUMN "driverResponseAt" TIMESTAMP(3),
  ADD COLUMN "driverResponseReason" VARCHAR(300);

-- CreateTable
CREATE TABLE "logistics_shifts" (
    "id" UUID NOT NULL,
    "driverId" UUID NOT NULL,
    "vehicleId" UUID NOT NULL,
    "warehouseId" UUID,
    "status" "LgxShiftStatus" NOT NULL DEFAULT 'OPEN',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "startOdometerKm" INTEGER NOT NULL,
    "startOdometerPhotoKey" VARCHAR(300),
    "startOdometerSha256" CHAR(64),
    "checklist" JSONB NOT NULL,
    "answers" JSONB NOT NULL,
    "coldBlocked" BOOLEAN NOT NULL DEFAULT false,
    "coldBlockedReasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "startLat" DECIMAL(9,6) NOT NULL,
    "startLng" DECIMAL(9,6) NOT NULL,
    "startAccuracyM" INTEGER,
    "lastLat" DECIMAL(9,6),
    "lastLng" DECIMAL(9,6),
    "lastPingAt" TIMESTAMP(3),
    "longShiftFlaggedAt" TIMESTAMP(3),
    "endOdometerKm" INTEGER,
    "endOdometerPhotoKey" VARCHAR(300),
    "closeReason" VARCHAR(20),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_shifts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "logistics_checklist_templates" (
    "id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "appliesTo" VARCHAR(12) NOT NULL,
    "items" JSONB NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_checklist_templates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex (new, empty tables: built inline)
CREATE INDEX "logistics_shifts_driverId_startedAt_idx" ON "logistics_shifts"("driverId", "startedAt" DESC);
CREATE INDEX "logistics_shifts_vehicleId_startedAt_idx" ON "logistics_shifts"("vehicleId", "startedAt" DESC);
CREATE INDEX "logistics_shifts_warehouseId_status_startedAt_idx" ON "logistics_shifts"("warehouseId", "status", "startedAt" DESC);
CREATE INDEX "logistics_shifts_status_startedAt_idx" ON "logistics_shifts"("status", "startedAt");
CREATE UNIQUE INDEX "logistics_checklist_templates_code_key" ON "logistics_checklist_templates"("code");
CREATE INDEX "logistics_checklist_templates_status_appliesTo_idx" ON "logistics_checklist_templates"("status", "appliesTo");

-- One OPEN shift per driver and per vehicle (two devices / two drivers cannot both start).
CREATE UNIQUE INDEX "logistics_shifts_open_driver_key" ON "logistics_shifts" ("driverId") WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "logistics_shifts_open_vehicle_key" ON "logistics_shifts" ("vehicleId") WHERE "status" = 'OPEN';
