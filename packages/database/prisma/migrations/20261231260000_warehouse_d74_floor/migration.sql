-- CreateEnum
CREATE TYPE "WmsFloorTaskKind" AS ENUM ('PUTAWAY', 'REPLENISH', 'BIN_TRANSFER');

-- CreateEnum
CREATE TYPE "WmsFloorTaskStatus" AS ENUM ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'PENDING_APPROVAL', 'DONE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsFloorApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateTable
CREATE TABLE "warehouse_floor_tasks" (
    "id" UUID NOT NULL,
    "taskNo" VARCHAR(20) NOT NULL,
    "kind" "WmsFloorTaskKind" NOT NULL,
    "status" "WmsFloorTaskStatus" NOT NULL DEFAULT 'OPEN',
    "warehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "ownerType" "WmsOwnerType" NOT NULL,
    "vendorId" UUID,
    "receiptId" UUID,
    "lineNo" INTEGER,
    "cnNo" VARCHAR(20),
    "sourceBinId" UUID,
    "destBinId" UUID,
    "qty" INTEGER NOT NULL,
    "scannedQty" INTEGER NOT NULL DEFAULT 0,
    "allocatedBinId" UUID,
    "allocatedQty" INTEGER NOT NULL DEFAULT 0,
    "approvalId" UUID,
    "usedAlternate" BOOLEAN NOT NULL DEFAULT false,
    "sourceScannedAt" TIMESTAMP(3),
    "binVerifiedAt" TIMESTAMP(3),
    "priority" VARCHAR(8) NOT NULL DEFAULT 'NORMAL',
    "storageClass" VARCHAR(10) NOT NULL,
    "assigneeId" UUID,
    "assignedAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "completedBy" UUID,
    "movedQty" INTEGER NOT NULL DEFAULT 0,
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelReason" VARCHAR(300),
    "createKey" VARCHAR(80),
    "confirmKey" VARCHAR(80),
    "createdBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_floor_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_floor_scans" (
    "id" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "step" VARCHAR(8) NOT NULL,
    "code" VARCHAR(80) NOT NULL,
    "method" VARCHAR(8) NOT NULL,
    "reasonCode" VARCHAR(30),
    "kind" VARCHAR(8),
    "qty" INTEGER NOT NULL DEFAULT 0,
    "ok" BOOLEAN NOT NULL,
    "reason" VARCHAR(40),
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_floor_scans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_unit_claims" (
    "unitCode" VARCHAR(64) NOT NULL,
    "taskId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_unit_claims_pkey" PRIMARY KEY ("unitCode")
);

-- CreateTable
CREATE TABLE "warehouse_floor_approvals" (
    "id" UUID NOT NULL,
    "approvalNo" VARCHAR(20) NOT NULL,
    "taskId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "type" VARCHAR(10) NOT NULL,
    "binId" UUID NOT NULL,
    "reasonCode" VARCHAR(30) NOT NULL,
    "note" VARCHAR(500),
    "status" "WmsFloorApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_floor_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_putaway_strategies" (
    "warehouseId" UUID NOT NULL,
    "rules" JSONB NOT NULL,
    "auditNo" VARCHAR(20),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_putaway_strategies_pkey" PRIMARY KEY ("warehouseId")
);

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_floor_tasks_taskNo_key" ON "warehouse_floor_tasks"("taskNo");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_floor_tasks_createKey_key" ON "warehouse_floor_tasks"("createKey");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_floor_tasks_confirmKey_key" ON "warehouse_floor_tasks"("confirmKey");

-- CreateIndex
CREATE INDEX "warehouse_floor_tasks_warehouseId_kind_status_createdAt_idx" ON "warehouse_floor_tasks"("warehouseId", "kind", "status", "createdAt");

-- CreateIndex
CREATE INDEX "warehouse_floor_tasks_assigneeId_status_idx" ON "warehouse_floor_tasks"("assigneeId", "status");

-- CreateIndex
CREATE INDEX "warehouse_floor_tasks_allocatedBinId_status_idx" ON "warehouse_floor_tasks"("allocatedBinId", "status");

-- CreateIndex
CREATE INDEX "warehouse_floor_tasks_receiptId_idx" ON "warehouse_floor_tasks"("receiptId");

-- CreateIndex
CREATE INDEX "warehouse_floor_tasks_destBinId_status_idx" ON "warehouse_floor_tasks"("destBinId", "status");

-- CreateIndex
CREATE INDEX "warehouse_floor_scans_taskId_createdAt_idx" ON "warehouse_floor_scans"("taskId", "createdAt");

-- CreateIndex
CREATE INDEX "warehouse_unit_claims_taskId_idx" ON "warehouse_unit_claims"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_floor_approvals_approvalNo_key" ON "warehouse_floor_approvals"("approvalNo");

-- CreateIndex
CREATE INDEX "warehouse_floor_approvals_warehouseId_status_createdAt_idx" ON "warehouse_floor_approvals"("warehouseId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "warehouse_floor_approvals_taskId_idx" ON "warehouse_floor_approvals"("taskId");

-- One live put-away per CN line; one open replenishment per destination bin + SKU.
CREATE UNIQUE INDEX "warehouse_floor_tasks_putaway_line_uq" ON "warehouse_floor_tasks"("receiptId", "lineNo") WHERE "kind" = 'PUTAWAY' AND "status" <> 'CANCELLED';
CREATE UNIQUE INDEX "warehouse_floor_tasks_replenish_open_uq" ON "warehouse_floor_tasks"("destBinId", "variantId") WHERE "kind" = 'REPLENISH' AND "status" NOT IN ('DONE', 'CANCELLED');

-- Floor scans are append-only.
CREATE TRIGGER "warehouse_floor_scans_append_only" BEFORE UPDATE OR DELETE ON "warehouse_floor_scans"
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_mutation();
