-- D-67 Phase 1: logistics-service foundation (driver profiles, vehicle compliance, documents, trip
-- read copy, settings, audit) + warehouse fleet columns for the driver app.

-- CreateEnum
CREATE TYPE "LgxDriverType" AS ENUM ('EMPLOYEE', 'PARTNER', 'THREE_PL');
CREATE TYPE "LgxOwnerType" AS ENUM ('DRIVER', 'VEHICLE');
CREATE TYPE "LgxDocType" AS ENUM ('DRIVING_LICENCE', 'VEHICLE_INSURANCE', 'VEHICLE_PERMIT', 'PUC', 'VEHICLE_FITNESS', 'COLD_CHAIN_TRAINING', 'AADHAAR', 'PAN');
CREATE TYPE "LgxDocStatus" AS ENUM ('UNDER_REVIEW', 'VERIFIED', 'REJECTED', 'EXPIRED', 'SUPERSEDED');
CREATE TYPE "WmsDriverType" AS ENUM ('EMPLOYEE', 'PARTNER', 'THREE_PL');

-- Warehouse fleet (D-67): driver-app login, driver type, default vehicle, eligibility from
-- logistics-service. "appUserId" is NEW (the legacy "userId" staff link keeps its old meaning);
-- its unique index is in its own CONCURRENTLY migration.
ALTER TABLE "warehouse_dispatch_drivers"
  ADD COLUMN "appUserId" UUID,
  ADD COLUMN "driverType" "WmsDriverType" NOT NULL DEFAULT 'EMPLOYEE',
  ADD COLUMN "defaultVehicleId" UUID,
  ADD COLUMN "eligible" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "coldEligible" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "eligibilityReasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "eligibilityVersion" INTEGER NOT NULL DEFAULT 0;

-- Drivers of a 3PL carrier are THREE_PL (everyone else stays EMPLOYEE until Dispatch edits them).
UPDATE "warehouse_dispatch_drivers" d
   SET "driverType" = 'THREE_PL'
  FROM "warehouse_dispatch_carriers" c
 WHERE d."carrierId" = c."id" AND c."type" = 'THREE_PL';

ALTER TABLE "warehouse_dispatch_vehicles"
  ADD COLUMN "eligible" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "coldEligible" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "eligibilityReasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "eligibilityVersion" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "warehouse_dispatch_trips" ADD COLUMN "assignmentVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "logistics_driver_profiles" (
    "driverId" UUID NOT NULL,
    "userId" UUID,
    "warehouseId" UUID,
    "carrierId" UUID,
    "driverType" "LgxDriverType" NOT NULL,
    "defaultVehicleId" UUID,
    "fleetStatus" VARCHAR(12) NOT NULL,
    "photoKey" VARCHAR(300),
    "locationConsentVersion" INTEGER,
    "locationConsentAt" TIMESTAMP(3),
    "panCipher" BYTEA,
    "panKeyId" SMALLINT,
    "panHash" CHAR(64),
    "panMasked" VARCHAR(10),
    "aadhaarLast4" CHAR(4),
    "eligible" BOOLEAN NOT NULL DEFAULT false,
    "coldEligible" BOOLEAN NOT NULL DEFAULT false,
    "eligibilityReasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "eligibilityValidUntil" DATE,
    "eligibilityVersion" INTEGER NOT NULL DEFAULT 0,
    "sourceVersion" INTEGER NOT NULL DEFAULT -1,
    "deletedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_driver_profiles_pkey" PRIMARY KEY ("driverId")
);

-- CreateTable
CREATE TABLE "logistics_vehicle_compliance" (
    "vehicleId" UUID NOT NULL,
    "regNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID,
    "carrierId" UUID,
    "vehicleClass" VARCHAR(20) NOT NULL,
    "refrigerated" BOOLEAN NOT NULL DEFAULT false,
    "fleetStatus" VARCHAR(12) NOT NULL,
    "eligible" BOOLEAN NOT NULL DEFAULT false,
    "coldEligible" BOOLEAN NOT NULL DEFAULT false,
    "eligibilityReasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "eligibilityValidUntil" DATE,
    "eligibilityVersion" INTEGER NOT NULL DEFAULT 0,
    "sourceVersion" INTEGER NOT NULL DEFAULT -1,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_vehicle_compliance_pkey" PRIMARY KEY ("vehicleId")
);

-- CreateTable
CREATE TABLE "logistics_documents" (
    "id" UUID NOT NULL,
    "ownerType" "LgxOwnerType" NOT NULL,
    "ownerId" UUID NOT NULL,
    "warehouseId" UUID,
    "docType" "LgxDocType" NOT NULL,
    "numberCipher" BYTEA,
    "numberKeyId" SMALLINT,
    "numberHash" CHAR(64),
    "numberMasked" VARCHAR(24),
    "validUntil" DATE,
    "mediaKey" VARCHAR(300) NOT NULL,
    "fileName" VARCHAR(160) NOT NULL,
    "size" INTEGER NOT NULL,
    "contentType" VARCHAR(60) NOT NULL,
    "sha256" CHAR(64),
    "storedSha256" CHAR(64),
    "status" "LgxDocStatus" NOT NULL DEFAULT 'UNDER_REVIEW',
    "rejectReason" VARCHAR(300),
    "submittedBy" UUID NOT NULL,
    "submittedByType" VARCHAR(8) NOT NULL,
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "noticeDays" SMALLINT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_trip_views" (
    "tripId" UUID NOT NULL,
    "tripNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "type" VARCHAR(12) NOT NULL,
    "status" VARCHAR(12) NOT NULL,
    "driverId" UUID,
    "vehicleId" UUID,
    "assignmentVersion" INTEGER NOT NULL DEFAULT 0,
    "shipmentIds" UUID[],
    "plannedDepartAt" TIMESTAMP(3),
    "departedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "sourceVersion" INTEGER NOT NULL DEFAULT -1,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_trip_views_pkey" PRIMARY KEY ("tripId")
);

-- CreateTable
CREATE TABLE "logistics_settings" (
    "key" VARCHAR(60) NOT NULL,
    "value" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedByUserId" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "logistics_audit_logs" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "actorType" VARCHAR(12) NOT NULL,
    "action" VARCHAR(60) NOT NULL,
    "targetType" VARCHAR(30) NOT NULL,
    "targetId" VARCHAR(60) NOT NULL,
    "warehouseId" UUID,
    "before" JSONB,
    "after" JSONB,
    "reason" VARCHAR(500),
    "requestId" VARCHAR(64),
    "ip" VARCHAR(45),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "logistics_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "logistics_driver_profiles_userId_key" ON "logistics_driver_profiles"("userId");
CREATE INDEX "logistics_driver_profiles_warehouseId_eligible_idx" ON "logistics_driver_profiles"("warehouseId", "eligible");
CREATE INDEX "logistics_vehicle_compliance_warehouseId_eligible_idx" ON "logistics_vehicle_compliance"("warehouseId", "eligible");
CREATE INDEX "logistics_vehicle_compliance_regNo_idx" ON "logistics_vehicle_compliance"("regNo");
CREATE INDEX "logistics_documents_ownerType_ownerId_docType_status_idx" ON "logistics_documents"("ownerType", "ownerId", "docType", "status");
CREATE INDEX "logistics_documents_status_createdAt_idx" ON "logistics_documents"("status", "createdAt");
CREATE INDEX "logistics_documents_warehouseId_status_createdAt_idx" ON "logistics_documents"("warehouseId", "status", "createdAt");
CREATE INDEX "logistics_documents_status_validUntil_idx" ON "logistics_documents"("status", "validUntil");
CREATE INDEX "logistics_trip_views_driverId_status_idx" ON "logistics_trip_views"("driverId", "status");
CREATE INDEX "logistics_trip_views_warehouseId_status_idx" ON "logistics_trip_views"("warehouseId", "status");
CREATE INDEX "logistics_audit_logs_targetType_targetId_at_idx" ON "logistics_audit_logs"("targetType", "targetId", "at");
CREATE INDEX "logistics_audit_logs_actorUserId_at_idx" ON "logistics_audit_logs"("actorUserId", "at");
CREATE INDEX "logistics_audit_logs_at_idx" ON "logistics_audit_logs"("at");

-- One live PAN per person (keyed HMAC). NULL = no PAN yet: the only intended multi-NULL unique.
CREATE UNIQUE INDEX "logistics_driver_profiles_live_pan_key" ON "logistics_driver_profiles" ("panHash")
  WHERE "panHash" IS NOT NULL AND "deletedAt" IS NULL;

-- One document UNDER_REVIEW and one VERIFIED per (owner, type): a replacement waits for review
-- while the current verified one stays valid (all key columns are NOT NULL).
CREATE UNIQUE INDEX "logistics_documents_one_under_review_key" ON "logistics_documents" ("ownerType", "ownerId", "docType")
  WHERE "status" = 'UNDER_REVIEW';
CREATE UNIQUE INDEX "logistics_documents_one_verified_key" ON "logistics_documents" ("ownerType", "ownerId", "docType")
  WHERE "status" = 'VERIFIED';

ALTER TABLE "logistics_documents" ADD CONSTRAINT "logistics_documents_submitter_check"
  CHECK ("submittedByType" IN ('DRIVER', 'STAFF'));
ALTER TABLE "logistics_documents" ADD CONSTRAINT "logistics_documents_aadhaar_check"
  CHECK ("docType" <> 'AADHAAR' OR "numberCipher" IS NULL);

-- Append-only audit: rows can be inserted, never changed or deleted.
CREATE OR REPLACE FUNCTION logistics_audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'logistics_audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "logistics_audit_logs_no_update_delete"
  BEFORE UPDATE OR DELETE ON "logistics_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION logistics_audit_logs_immutable();
