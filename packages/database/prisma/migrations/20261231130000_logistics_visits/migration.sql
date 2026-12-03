-- D-67 Phase 4: driver-app stop visits (handover evidence, confirm saga) + contact attempts;
-- warehouse POD gains the saga source (sourceRef, its unique index is the next migration), the
-- farm-side handover time and the final cold check.

-- CreateEnum
CREATE TYPE "LgxVisitStatus" AS ENUM ('STARTED', 'ARRIVED', 'VERIFIED', 'AWAITING_OVERRIDE', 'CONFIRMING', 'OVERRIDE_PENDING', 'SYNC_REJECTED', 'DELIVERED', 'FAILING', 'FAILED');

-- AlterEnum
ALTER TYPE "WmsDeliveredVia" ADD VALUE 'DRIVER_APP';

ALTER TABLE "warehouse_pods" ADD COLUMN     "arrivalTempC" DECIMAL(5,1),
ADD COLUMN     "handoverPoint" VARCHAR(120),
ADD COLUMN     "occurredAt" TIMESTAMP(3),
ADD COLUMN     "sourceRef" UUID,
ADD COLUMN     "tempStatus" VARCHAR(16);

-- CreateTable
CREATE TABLE "logistics_stop_visits" (
    "id" UUID NOT NULL,
    "tripId" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "driverId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "status" "LgxVisitStatus" NOT NULL DEFAULT 'STARTED',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "arrivedAt" TIMESTAMP(3),
    "arrivedLat" DECIMAL(9,6),
    "arrivedLng" DECIMAL(9,6),
    "distanceFromDropM" INTEGER,
    "otpVerifiedAt" TIMESTAMP(3),
    "overrideReason" VARCHAR(20),
    "overrideNote" VARCHAR(500),
    "seals" JSONB,
    "noDamageLeakShortage" BOOLEAN,
    "photos" JSONB NOT NULL DEFAULT '{}',
    "lines" JSONB,
    "rxConfirmedLineNos" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "receiverName" VARCHAR(120),
    "handoverPoint" VARCHAR(120),
    "signatureKey" VARCHAR(300),
    "capturedAt" TIMESTAMP(3),
    "skewMs" INTEGER,
    "occurredAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3),
    "timeSource" VARCHAR(8),
    "warehouseSync" VARCHAR(10),
    "syncAttempts" INTEGER NOT NULL DEFAULT 0,
    "nextSyncAt" TIMESTAMP(3),
    "lastError" VARCHAR(300),
    "failureReason" VARCHAR(30),
    "failureNote" VARCHAR(500),
    "failurePhotos" JSONB NOT NULL DEFAULT '[]',
    "failedAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_stop_visits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_contact_attempts" (
    "id" UUID NOT NULL,
    "visitId" UUID NOT NULL,
    "channel" VARCHAR(10) NOT NULL,
    "outcome" VARCHAR(14) NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "logistics_contact_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "logistics_stop_visits_tripId_idx" ON "logistics_stop_visits"("tripId");

-- CreateIndex
CREATE INDEX "logistics_stop_visits_driverId_startedAt_idx" ON "logistics_stop_visits"("driverId", "startedAt" DESC);

-- CreateIndex
CREATE INDEX "logistics_stop_visits_status_nextSyncAt_idx" ON "logistics_stop_visits"("status", "nextSyncAt");

-- CreateIndex
CREATE INDEX "logistics_stop_visits_warehouseId_status_idx" ON "logistics_stop_visits"("warehouseId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "logistics_stop_visits_shipmentId_attemptNo_key" ON "logistics_stop_visits"("shipmentId", "attemptNo");

-- CreateIndex
CREATE INDEX "logistics_contact_attempts_visitId_at_idx" ON "logistics_contact_attempts"("visitId", "at");

