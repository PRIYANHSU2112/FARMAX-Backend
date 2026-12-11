-- CreateEnum
CREATE TYPE "WmsColdDeviceKind" AS ENUM ('SENSOR', 'GATEWAY');

-- CreateEnum
CREATE TYPE "WmsColdExcursionStatus" AS ENUM ('OPEN', 'RECOVERED', 'UNDER_INVESTIGATION', 'CLOSED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "WmsColdPolicyStatus" AS ENUM ('DRAFT', 'ACTIVE', 'SUPERSEDED', 'RETIRED');

-- AlterTable
ALTER TABLE "warehouse_assets" ADD COLUMN     "conditionedAt" TIMESTAMP(3),
ADD COLUMN     "model" VARCHAR(60);

-- AlterTable
ALTER TABLE "warehouse_quality_holds" ALTER COLUMN "createdBy" DROP NOT NULL;

-- CreateTable
CREATE TABLE "warehouse_cold_devices" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "zoneId" UUID,
    "kind" "WmsColdDeviceKind" NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "gatewayId" UUID,
    "model" VARCHAR(60),
    "serialNo" VARCHAR(60),
    "intervalSeconds" INTEGER NOT NULL DEFAULT 300,
    "calibratedUntil" DATE,
    "status" VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
    "lastReadingAt" TIMESTAMP(3),
    "lastTempC" DECIMAL(5,2),
    "offlineSince" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_cold_devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_cold_gateway_keys" (
    "id" UUID NOT NULL,
    "gatewayId" UUID NOT NULL,
    "kid" VARCHAR(24) NOT NULL,
    "keyHash" CHAR(64) NOT NULL,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "revokedBy" UUID,
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "warehouse_cold_gateway_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_cold_readings" (
    "deviceId" UUID NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "tempC" DECIMAL(5,2) NOT NULL,
    "humidity" DECIMAL(5,2),
    "source" VARCHAR(8) NOT NULL DEFAULT 'GATEWAY',
    "enteredBy" UUID,
    "reason" VARCHAR(300),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_cold_readings_pkey" PRIMARY KEY ("deviceId","at")
) PARTITION BY RANGE ("at");

-- CreateTable
CREATE TABLE "warehouse_cold_reading_hours" (
    "deviceId" UUID NOT NULL,
    "hour" TIMESTAMP(3) NOT NULL,
    "minC" DECIMAL(5,2) NOT NULL,
    "maxC" DECIMAL(5,2) NOT NULL,
    "sumC" DECIMAL(14,2) NOT NULL,
    "count" INTEGER NOT NULL,
    "arrSum" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "warehouse_cold_reading_hours_pkey" PRIMARY KEY ("deviceId","hour")
);

-- CreateTable
CREATE TABLE "warehouse_cold_excursions" (
    "id" UUID NOT NULL,
    "excNo" VARCHAR(30) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "zoneId" UUID,
    "deviceId" UUID NOT NULL,
    "policyId" UUID,
    "kind" VARCHAR(8) NOT NULL,
    "status" "WmsColdExcursionStatus" NOT NULL DEFAULT 'OPEN',
    "level" INTEGER NOT NULL DEFAULT 0,
    "levels" JSONB NOT NULL DEFAULT '[]',
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "peakC" DECIMAL(5,2) NOT NULL,
    "lastC" DECIMAL(5,2) NOT NULL,
    "holdIds" UUID[],
    "investigationId" UUID,
    "acknowledgedBy" UUID,
    "acknowledgedAt" TIMESTAMP(3),
    "raisedBy" UUID,
    "reason" VARCHAR(500),
    "closedBy" UUID,
    "closedAt" TIMESTAMP(3),
    "closeReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_cold_excursions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_cold_alarm_policies" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "scopeKey" VARCHAR(36) NOT NULL,
    "minC" DECIMAL(5,2) NOT NULL,
    "maxC" DECIMAL(5,2) NOT NULL,
    "hardMinC" DECIMAL(5,2) NOT NULL,
    "hardMaxC" DECIMAL(5,2) NOT NULL,
    "warnAfterMin" INTEGER NOT NULL,
    "criticalAfterMin" INTEGER NOT NULL,
    "holdAfterMin" INTEGER NOT NULL,
    "spikeDeltaC" DECIMAL(4,1),
    "spikeWithinSec" INTEGER,
    "offlineAfterMin" INTEGER NOT NULL DEFAULT 30,
    "status" "WmsColdPolicyStatus" NOT NULL DEFAULT 'DRAFT',
    "reference" VARCHAR(80),
    "remarks" VARCHAR(500),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedBy" UUID,
    "activatedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_cold_alarm_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_stability_policies" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "scopeKey" VARCHAR(36) NOT NULL,
    "minC" DECIMAL(5,2) NOT NULL,
    "maxC" DECIMAL(5,2) NOT NULL,
    "maxExcursionMinutes" INTEGER NOT NULL,
    "maxMktC" DECIMAL(5,2),
    "requiresLogger" BOOLEAN NOT NULL DEFAULT true,
    "coolant" VARCHAR(40),
    "maxTransitHours" INTEGER,
    "status" "WmsColdPolicyStatus" NOT NULL DEFAULT 'DRAFT',
    "reference" VARCHAR(80),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedBy" UUID,
    "activatedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_stability_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_cold_qualifications" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "zoneId" UUID NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "performedAt" DATE NOT NULL,
    "validUntil" DATE NOT NULL,
    "result" VARCHAR(4) NOT NULL,
    "reportKey" VARCHAR(300),
    "notes" VARCHAR(500),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_cold_qualifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_cold_calibrations" (
    "id" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "calibratedAt" DATE NOT NULL,
    "validUntil" DATE NOT NULL,
    "certificateNo" VARCHAR(60),
    "mediaKey" VARCHAR(300),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_cold_calibrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_batch_exposures" (
    "id" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "excursionId" UUID NOT NULL,
    "minutes" INTEGER NOT NULL,
    "peakC" DECIMAL(5,2) NOT NULL,
    "arrSum" DOUBLE PRECISION NOT NULL,
    "readings" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_batch_exposures_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "warehouse_cold_devices_gatewayId_idx" ON "warehouse_cold_devices"("gatewayId");

-- CreateIndex
CREATE INDEX "warehouse_cold_devices_zoneId_idx" ON "warehouse_cold_devices"("zoneId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_cold_devices_warehouseId_code_key" ON "warehouse_cold_devices"("warehouseId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_cold_gateway_keys_kid_key" ON "warehouse_cold_gateway_keys"("kid");

-- CreateIndex
CREATE INDEX "warehouse_cold_gateway_keys_gatewayId_idx" ON "warehouse_cold_gateway_keys"("gatewayId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_cold_excursions_excNo_key" ON "warehouse_cold_excursions"("excNo");

-- CreateIndex
CREATE INDEX "warehouse_cold_excursions_warehouseId_status_startedAt_idx" ON "warehouse_cold_excursions"("warehouseId", "status", "startedAt");

-- CreateIndex
CREATE INDEX "warehouse_cold_excursions_deviceId_startedAt_idx" ON "warehouse_cold_excursions"("deviceId", "startedAt");

-- CreateIndex
CREATE INDEX "warehouse_cold_alarm_policies_scopeKey_status_idx" ON "warehouse_cold_alarm_policies"("scopeKey", "status");

-- CreateIndex
CREATE INDEX "warehouse_stability_policies_scopeKey_status_idx" ON "warehouse_stability_policies"("scopeKey", "status");

-- CreateIndex
CREATE INDEX "warehouse_cold_qualifications_zoneId_validUntil_idx" ON "warehouse_cold_qualifications"("zoneId", "validUntil");

-- CreateIndex
CREATE INDEX "warehouse_cold_qualifications_warehouseId_validUntil_idx" ON "warehouse_cold_qualifications"("warehouseId", "validUntil");

-- CreateIndex
CREATE INDEX "warehouse_cold_calibrations_deviceId_validUntil_idx" ON "warehouse_cold_calibrations"("deviceId", "validUntil");

-- CreateIndex
CREATE INDEX "warehouse_batch_exposures_batchId_idx" ON "warehouse_batch_exposures"("batchId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_batch_exposures_excursionId_batchId_key" ON "warehouse_batch_exposures"("excursionId", "batchId");


-- Readings: default partition + this and the next 2 months (the ping-retention job adds later months).
CREATE TABLE "warehouse_cold_readings_default" PARTITION OF "warehouse_cold_readings" DEFAULT;
DO $$
DECLARE m date := date_trunc('month', now())::date;
BEGIN
  FOR i IN 0..2 LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "warehouse_cold_readings" FOR VALUES FROM (%L) TO (%L)',
      'warehouse_cold_readings_' || to_char(m + (i || ' month')::interval, 'YYYYMM'),
      m + (i || ' month')::interval,
      m + ((i + 1) || ' month')::interval);
  END LOOP;
END $$;

-- One OPEN excursion per device; one ACTIVE policy per scope.
CREATE UNIQUE INDEX "warehouse_cold_excursions_open_device_key" ON "warehouse_cold_excursions"("deviceId") WHERE "status" = 'OPEN';
CREATE UNIQUE INDEX "warehouse_cold_alarm_policies_active_key" ON "warehouse_cold_alarm_policies"("scopeKey") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "warehouse_stability_policies_active_key" ON "warehouse_stability_policies"("scopeKey") WHERE "status" = 'ACTIVE';

-- Batch exposure is an append-only record.
CREATE OR REPLACE FUNCTION warehouse_batch_exposures_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'warehouse_batch_exposures is append-only';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER warehouse_batch_exposures_no_change BEFORE UPDATE OR DELETE ON "warehouse_batch_exposures"
  FOR EACH ROW EXECUTE FUNCTION warehouse_batch_exposures_immutable();
