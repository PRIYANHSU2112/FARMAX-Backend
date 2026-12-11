-- D-77 W17: warehouse side of returns (pickup, receiving, grading, disposition).
-- CreateEnum
CREATE TYPE "WmsReturnStatus" AS ENUM ('EXPECTED', 'PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED', 'INSPECTED', 'CLOSED', 'CANCELLED');

-- CreateTable
CREATE TABLE "warehouse_returns" (
    "id" UUID NOT NULL,
    "returnNo" VARCHAR(20) NOT NULL,
    "sourceKey" VARCHAR(60) NOT NULL,
    "type" VARCHAR(16) NOT NULL,
    "status" "WmsReturnStatus" NOT NULL DEFAULT 'EXPECTED',
    "orderReturnId" UUID,
    "orderReturnNo" VARCHAR(20),
    "orderId" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "shipmentNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "biological" BOOLEAN NOT NULL DEFAULT false,
    "lines" JSONB NOT NULL,
    "units" JSONB NOT NULL DEFAULT '[]',
    "receiptId" UUID,
    "receiptNo" VARCHAR(20),
    "pickupDate" DATE,
    "driverId" UUID,
    "vehicleId" UUID,
    "pickupAttempts" INTEGER NOT NULL DEFAULT 0,
    "pickupFailReason" VARCHAR(300),
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "pickedUpAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3),
    "receivedBy" UUID,
    "inspectedAt" TIMESTAMP(3),
    "inspectedBy" UUID,
    "closedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(300),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_returns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_returns_returnNo_key" ON "warehouse_returns"("returnNo");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_returns_sourceKey_key" ON "warehouse_returns"("sourceKey");

-- CreateIndex
CREATE INDEX "warehouse_returns_warehouseId_status_createdAt_id_idx" ON "warehouse_returns"("warehouseId", "status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "warehouse_returns_warehouseId_createdAt_id_idx" ON "warehouse_returns"("warehouseId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "warehouse_returns_status_createdAt_id_idx" ON "warehouse_returns"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "warehouse_returns_orderId_idx" ON "warehouse_returns"("orderId");
