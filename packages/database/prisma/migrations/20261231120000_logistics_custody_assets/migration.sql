-- D-67 Phase 3: warehouse cold-chain assets (shippers, loggers, coolant) + package / trip custody
-- fields; logistics pickup custody (scans, issues), temperature readings, exceptions queue.

-- CreateEnum
CREATE TYPE "LgxCustodyKind" AS ENUM ('PICKUP', 'DROP');

-- CreateEnum
CREATE TYPE "LgxCustodyStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'ACCEPTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LgxExceptionStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "WmsAssetKind" AS ENUM ('SHIPPER', 'LOGGER', 'COOLANT');

-- CreateEnum
CREATE TYPE "WmsAssetStatus" AS ENUM ('AVAILABLE', 'PACKED', 'ISSUED', 'RETURNED', 'IN_CLEANING', 'QUARANTINE', 'LOST', 'RETIRED');

ALTER TABLE "warehouse_dispatch_trips" ADD COLUMN     "custodyId" UUID,
ADD COLUMN     "custodyStatus" VARCHAR(10) NOT NULL DEFAULT 'NONE';

ALTER TABLE "warehouse_packages" ADD COLUMN     "coolantCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "loggerSerial" VARCHAR(40),
ADD COLUMN     "sealNo" VARCHAR(40),
ADD COLUMN     "shipperTag" VARCHAR(40),
ADD COLUMN     "tempMaxC" DECIMAL(5,1),
ADD COLUMN     "tempMinC" DECIMAL(5,1);

-- CreateTable
CREATE TABLE "logistics_custody" (
    "id" UUID NOT NULL,
    "tripId" UUID NOT NULL,
    "kind" "LgxCustodyKind" NOT NULL,
    "stopRef" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "driverId" UUID NOT NULL,
    "vehicleId" UUID,
    "assignmentVersion" INTEGER NOT NULL,
    "status" "LgxCustodyStatus" NOT NULL DEFAULT 'DRAFT',
    "expectedCount" INTEGER NOT NULL,
    "checks" JSONB,
    "mileageStartKm" INTEGER,
    "submittedAt" TIMESTAMP(3),
    "submittedLat" DECIMAL(9,6),
    "submittedLng" DECIMAL(9,6),
    "decidedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "rejectReason" VARCHAR(300),
    "rejectCount" INTEGER NOT NULL DEFAULT 0,
    "cancelReason" VARCHAR(60),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_custody_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_custody_scans" (
    "custodyId" UUID NOT NULL,
    "packageId" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "code" VARCHAR(60) NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "logistics_custody_scans_pkey" PRIMARY KEY ("custodyId","packageId")
);

-- CreateTable
CREATE TABLE "logistics_custody_issues" (
    "id" UUID NOT NULL,
    "custodyId" UUID NOT NULL,
    "type" VARCHAR(12) NOT NULL,
    "packageIds" UUID[],
    "note" VARCHAR(500),
    "photos" JSONB NOT NULL DEFAULT '[]',
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "resolution" VARCHAR(20),
    "resolutionNote" VARCHAR(500),
    "resolvedBy" UUID,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "logistics_custody_issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_temp_readings" (
    "id" UUID NOT NULL,
    "custodyId" UUID,
    "visitId" UUID,
    "packageId" UUID NOT NULL,
    "loggerSerial" VARCHAR(40) NOT NULL,
    "stage" VARCHAR(10) NOT NULL,
    "currentC" DECIMAL(5,1) NOT NULL,
    "minC" DECIMAL(5,1),
    "maxC" DECIMAL(5,1),
    "rangeMinC" DECIMAL(5,1),
    "rangeMaxC" DECIMAL(5,1),
    "status" VARCHAR(16) NOT NULL,
    "loggerStarted" BOOLEAN NOT NULL DEFAULT true,
    "batteryPct" INTEGER,
    "readAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "source" VARCHAR(8) NOT NULL,
    "photoKey" VARCHAR(300),
    "photoSha256" CHAR(64),

    CONSTRAINT "logistics_temp_readings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_exceptions" (
    "id" UUID NOT NULL,
    "type" VARCHAR(30) NOT NULL,
    "refType" VARCHAR(20) NOT NULL,
    "refId" UUID NOT NULL,
    "severity" VARCHAR(10) NOT NULL,
    "status" "LgxExceptionStatus" NOT NULL DEFAULT 'OPEN',
    "warehouseId" UUID,
    "driverId" UUID,
    "tripId" UUID,
    "shipmentId" UUID,
    "title" VARCHAR(160) NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "raisedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ackBy" UUID,
    "ackAt" TIMESTAMP(3),
    "resolvedBy" UUID,
    "resolvedAt" TIMESTAMP(3),
    "resolution" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "logistics_exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_assets" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "kind" "WmsAssetKind" NOT NULL,
    "tag" VARCHAR(40) NOT NULL,
    "status" "WmsAssetStatus" NOT NULL DEFAULT 'AVAILABLE',
    "reuseCount" INTEGER NOT NULL DEFAULT 0,
    "reuseLimit" INTEGER,
    "calibratedUntil" DATE,
    "currentShipmentId" UUID,
    "currentTripId" UUID,
    "currentCustodyId" UUID,
    "note" VARCHAR(300),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_assets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_asset_movements" (
    "id" UUID NOT NULL,
    "assetId" UUID NOT NULL,
    "kind" VARCHAR(12) NOT NULL,
    "fromStatus" "WmsAssetStatus",
    "toStatus" "WmsAssetStatus" NOT NULL,
    "warehouseId" UUID NOT NULL,
    "toWarehouseId" UUID,
    "shipmentId" UUID,
    "tripId" UUID,
    "custodyId" UUID,
    "actorUserId" UUID,
    "note" VARCHAR(300),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_asset_movements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_asset_calibrations" (
    "id" UUID NOT NULL,
    "assetId" UUID NOT NULL,
    "calibratedAt" DATE NOT NULL,
    "validUntil" DATE NOT NULL,
    "certificateNo" VARCHAR(60),
    "mediaKey" VARCHAR(300),
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_asset_calibrations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "logistics_custody_tripId_idx" ON "logistics_custody"("tripId");

-- CreateIndex
CREATE INDEX "logistics_custody_warehouseId_status_submittedAt_idx" ON "logistics_custody"("warehouseId", "status", "submittedAt");

-- CreateIndex
CREATE INDEX "logistics_custody_driverId_createdAt_idx" ON "logistics_custody"("driverId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "logistics_custody_issues_custodyId_status_idx" ON "logistics_custody_issues"("custodyId", "status");

-- CreateIndex
CREATE INDEX "logistics_temp_readings_custodyId_idx" ON "logistics_temp_readings"("custodyId");

-- CreateIndex
CREATE INDEX "logistics_temp_readings_visitId_idx" ON "logistics_temp_readings"("visitId");

-- CreateIndex
CREATE UNIQUE INDEX "logistics_temp_readings_loggerSerial_stage_readAt_key" ON "logistics_temp_readings"("loggerSerial", "stage", "readAt");

-- CreateIndex
CREATE INDEX "logistics_exceptions_warehouseId_status_raisedAt_idx" ON "logistics_exceptions"("warehouseId", "status", "raisedAt" DESC);

-- CreateIndex
CREATE INDEX "logistics_exceptions_status_severity_raisedAt_idx" ON "logistics_exceptions"("status", "severity", "raisedAt" DESC);

-- CreateIndex
CREATE INDEX "logistics_exceptions_tripId_idx" ON "logistics_exceptions"("tripId");

-- CreateIndex
CREATE INDEX "logistics_exceptions_refType_refId_idx" ON "logistics_exceptions"("refType", "refId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_assets_tag_key" ON "warehouse_assets"("tag");

-- CreateIndex
CREATE INDEX "warehouse_assets_warehouseId_kind_status_idx" ON "warehouse_assets"("warehouseId", "kind", "status");

-- CreateIndex
CREATE INDEX "warehouse_assets_currentShipmentId_idx" ON "warehouse_assets"("currentShipmentId");

-- CreateIndex
CREATE INDEX "warehouse_assets_currentTripId_idx" ON "warehouse_assets"("currentTripId");

-- CreateIndex
CREATE INDEX "warehouse_asset_movements_assetId_at_idx" ON "warehouse_asset_movements"("assetId", "at");

-- CreateIndex
CREATE INDEX "warehouse_asset_movements_tripId_idx" ON "warehouse_asset_movements"("tripId");

-- CreateIndex
CREATE INDEX "warehouse_asset_calibrations_assetId_validUntil_idx" ON "warehouse_asset_calibrations"("assetId", "validUntil");

-- CreateIndex


-- Driver-side copy of the pickup custody state (decline is refused once it is submitted).
ALTER TABLE "logistics_trip_views" ADD COLUMN "custodyStatus" VARCHAR(10);

-- One live custody per (trip, kind, stop): stopRef is NOT NULL, so the key cannot be bypassed.
CREATE UNIQUE INDEX "logistics_custody_live_key" ON "logistics_custody" ("tripId", "kind", "stopRef")
  WHERE "status" IN ('DRAFT', 'SUBMITTED', 'ACCEPTED');

-- One open exception per subject (raising again while it is open is a no-op).
CREATE UNIQUE INDEX "logistics_exceptions_open_key" ON "logistics_exceptions" ("type", "refType", "refId")
  WHERE "status" <> 'RESOLVED';

-- A custody issues an asset once (a replayed custody event is a no-op).
CREATE UNIQUE INDEX "warehouse_asset_movements_issue_key" ON "warehouse_asset_movements" ("assetId", "custodyId")
  WHERE "kind" = 'ISSUE';

-- Asset movements are append-only.
CREATE OR REPLACE FUNCTION warehouse_asset_movements_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'warehouse_asset_movements is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "warehouse_asset_movements_no_update_delete"
  BEFORE UPDATE OR DELETE ON "warehouse_asset_movements"
  FOR EACH ROW EXECUTE FUNCTION warehouse_asset_movements_immutable();
