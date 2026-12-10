-- D-74 Phase 5: dashboards W1 read models (daily stats custody / physical / accounting / value,
-- fulfilment SLA counters, movement-daily) + alerts. New columns are constant defaults (no rewrite).

-- CreateEnum
CREATE TYPE "WmsAlertType" AS ENUM ('LOW_STOCK', 'OUT_OF_STOCK', 'EXPIRY', 'DELAYED', 'EXCEPTION', 'GATE_BLOCKED', 'BIN', 'COUNT_DUE', 'QUALITY');

-- CreateEnum
CREATE TYPE "WmsAlertSeverity" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateEnum
CREATE TYPE "WmsAlertStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

-- AlterTable
ALTER TABLE "warehouse_daily_stats" ADD COLUMN     "accounting" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "damaged" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "inbound" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "nearExpiryBatches" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "outbound" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "physical" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "qcHold" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "quarantined" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "stockValue" DECIMAL(16,2) NOT NULL DEFAULT 0,
ADD COLUMN     "stockValueBasis" VARCHAR(8);

-- AlterTable
ALTER TABLE "warehouse_fulfilment_daily" ADD COLUMN     "dockToStockCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "dockToStockMinSum" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "onTimeInFull" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "warehouse_movement_daily" (
    "warehouseId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "rootCategoryId" UUID NOT NULL,
    "inbound" INTEGER NOT NULL DEFAULT 0,
    "outbound" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_movement_daily_pkey" PRIMARY KEY ("warehouseId","day","rootCategoryId")
);

-- CreateTable
CREATE TABLE "warehouse_alerts" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "type" "WmsAlertType" NOT NULL,
    "severity" "WmsAlertSeverity" NOT NULL,
    "dedupeKey" VARCHAR(160) NOT NULL,
    "subjectKind" VARCHAR(30) NOT NULL,
    "subjectId" UUID,
    "subjectLabel" VARCHAR(200) NOT NULL,
    "detail" VARCHAR(500) NOT NULL,
    "actionLabel" VARCHAR(60),
    "actionKind" VARCHAR(40),
    "actionRefId" UUID,
    "status" "WmsAlertStatus" NOT NULL DEFAULT 'OPEN',
    "raisedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acknowledgedAt" TIMESTAMP(3),
    "acknowledgedBy" UUID,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" VARCHAR(40),

    CONSTRAINT "warehouse_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "warehouse_movement_daily_day_idx" ON "warehouse_movement_daily"("day");

-- CreateIndex
CREATE INDEX "warehouse_alerts_warehouseId_status_raisedAt_id_idx" ON "warehouse_alerts"("warehouseId", "status", "raisedAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "warehouse_alerts_raisedAt_warehouseId_idx" ON "warehouse_alerts"("raisedAt", "warehouseId");

-- One live (OPEN / ACKNOWLEDGED) alert per condition: the sweep inserts ON CONFLICT DO NOTHING.
CREATE UNIQUE INDEX "warehouse_alerts_live_dedupe" ON "warehouse_alerts"("dedupeKey") WHERE "status" <> 'RESOLVED';
