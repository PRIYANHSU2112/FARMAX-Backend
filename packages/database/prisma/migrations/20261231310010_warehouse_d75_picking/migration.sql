-- D-75 P2 picking (Figma 06): scan log, short picks, waves (zones, carts / put-walls, slots).

CREATE TYPE "WmsScanStage" AS ENUM ('PICK', 'PACK', 'LOAD');
CREATE TYPE "WmsShortPickStatus" AS ENUM ('OPEN', 'REALLOCATED', 'ESCALATED', 'CANCELLED');
CREATE TYPE "WmsPickContainerType" AS ENUM ('CART', 'PUT_WALL');
CREATE TYPE "WmsContainerSlotStatus" AS ENUM ('OPEN', 'BLOCKED', 'CONSOLIDATED', 'RELEASED');
CREATE TYPE "WmsSlotBlockReason" AS ENUM ('HOLD', 'UNLOAD');

-- Waves = pick batches with a plan (older B-#### batches keep these null).
ALTER TABLE "warehouse_pick_batches"
  ADD COLUMN "name" VARCHAR(80),
  ADD COLUMN "method" VARCHAR(12),
  ADD COLUMN "groupBy" VARCHAR(12),
  ADD COLUMN "zoneId" UUID,
  ADD COLUMN "routeId" UUID,
  ADD COLUMN "cutoffAt" TIMESTAMP(3),
  ADD COLUMN "assigneeUserId" UUID,
  ADD COLUMN "releasedAt" TIMESTAMP(3),
  ADD COLUMN "releasedBy" UUID,
  ADD COLUMN "closedReason" VARCHAR(300),
  ADD COLUMN "closedBy" UUID,
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;

-- 06.16 picking exception: the scanned code and evidence photos.
ALTER TABLE "warehouse_exceptions"
  ADD COLUMN "scannedRef" VARCHAR(60),
  ADD COLUMN "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- 06.01 / 06.30 counters.
ALTER TABLE "warehouse_fulfilment_daily"
  ADD COLUMN "itemsPicked" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "itemsPacked" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "scansOk" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "scansBad" INTEGER NOT NULL DEFAULT 0;

-- ── Hand-written: scan log, monthly range partitions on "at" (ping-retention adds months,
-- drops > 6 months). New empty table: plain CREATE INDEX on the parent.
CREATE TABLE "warehouse_scan_logs" (
    "id" UUID NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "warehouseId" UUID NOT NULL,
    "stage" "WmsScanStage" NOT NULL,
    "result" VARCHAR(20) NOT NULL,
    "code" VARCHAR(120) NOT NULL,
    "binCode" VARCHAR(60),
    "qty" INTEGER NOT NULL DEFAULT 0,
    "shipmentId" UUID,
    "allocationId" UUID,
    "pickBatchId" UUID,
    "packageId" UUID,
    "tripId" UUID,
    "userId" UUID,
    "detail" JSONB,
    CONSTRAINT "warehouse_scan_logs_pkey" PRIMARY KEY ("id", "at")
) PARTITION BY RANGE ("at");
CREATE TABLE "warehouse_scan_logs_default" PARTITION OF "warehouse_scan_logs" DEFAULT;
DO $$
DECLARE m date := date_trunc('month', now())::date;
BEGIN
  FOR i IN 0..2 LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF "warehouse_scan_logs" FOR VALUES FROM (%L) TO (%L)',
      'warehouse_scan_logs_' || to_char(m + (i || ' month')::interval, 'YYYYMM'),
      m + (i || ' month')::interval,
      m + ((i + 1) || ' month')::interval);
  END LOOP;
END $$;
CREATE INDEX "warehouse_scan_logs_warehouseId_at_idx" ON "warehouse_scan_logs"("warehouseId", "at" DESC);
CREATE INDEX "warehouse_scan_logs_shipmentId_at_idx" ON "warehouse_scan_logs"("shipmentId", "at");

CREATE TABLE "warehouse_short_picks" (
    "id" UUID NOT NULL,
    "spNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "allocationId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "binId" UUID,
    "expectedQty" INTEGER NOT NULL,
    "shortQty" INTEGER NOT NULL,
    "reasonCode" VARCHAR(20) NOT NULL,
    "note" VARCHAR(500),
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "WmsShortPickStatus" NOT NULL DEFAULT 'OPEN',
    "reportedBy" UUID,
    "resolvedBy" UUID,
    "resolvedAt" TIMESTAMP(3),
    "resolution" JSONB,
    "binExceptionId" UUID,
    "countId" UUID,
    "exceptionId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_short_picks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "warehouse_short_picks_qty_check" CHECK ("shortQty" > 0 AND "shortQty" <= "expectedQty")
);
CREATE UNIQUE INDEX "warehouse_short_picks_spNo_key" ON "warehouse_short_picks"("spNo");
CREATE INDEX "warehouse_short_picks_warehouseId_status_createdAt_idx" ON "warehouse_short_picks"("warehouseId", "status", "createdAt" DESC);
CREATE INDEX "warehouse_short_picks_shipmentId_idx" ON "warehouse_short_picks"("shipmentId");
-- Hand-written: one OPEN short pick per allocation (report ×2 → 409 SHORT_PICK_OPEN).
CREATE UNIQUE INDEX "warehouse_short_picks_open_allocation_key" ON "warehouse_short_picks"("allocationId") WHERE "status" = 'OPEN';

CREATE TABLE "warehouse_wave_zones" (
    "pickBatchId" UUID NOT NULL,
    "zoneId" UUID NOT NULL,
    "operatorUserId" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_wave_zones_pkey" PRIMARY KEY ("pickBatchId", "zoneId")
);
CREATE INDEX "warehouse_wave_zones_operatorUserId_idx" ON "warehouse_wave_zones"("operatorUserId");

CREATE TABLE "warehouse_pick_containers" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "type" "WmsPickContainerType" NOT NULL,
    "slotCount" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" VARCHAR(200),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_pick_containers_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "warehouse_pick_containers_slots_check" CHECK ("slotCount" BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX "warehouse_pick_containers_warehouseId_code_key" ON "warehouse_pick_containers"("warehouseId", "code");

CREATE TABLE "warehouse_pick_container_slots" (
    "id" UUID NOT NULL,
    "containerId" UUID NOT NULL,
    "slotNo" INTEGER NOT NULL,
    "pickBatchId" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "status" "WmsContainerSlotStatus" NOT NULL DEFAULT 'OPEN',
    "blockReason" "WmsSlotBlockReason",
    "assignedBy" UUID,
    "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consolidatedAt" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),
    "releasedBy" UUID,
    CONSTRAINT "warehouse_pick_container_slots_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "warehouse_pick_container_slots_pickBatchId_shipmentId_key" ON "warehouse_pick_container_slots"("pickBatchId", "shipmentId");
CREATE INDEX "warehouse_pick_container_slots_containerId_status_idx" ON "warehouse_pick_container_slots"("containerId", "status");
CREATE INDEX "warehouse_pick_container_slots_shipmentId_idx" ON "warehouse_pick_container_slots"("shipmentId");
-- Hand-written: a slot holds one order at a time (assign ×10 → one wins).
CREATE UNIQUE INDEX "warehouse_pick_container_slots_live_key" ON "warehouse_pick_container_slots"("containerId", "slotNo") WHERE "status" IN ('OPEN', 'BLOCKED');
