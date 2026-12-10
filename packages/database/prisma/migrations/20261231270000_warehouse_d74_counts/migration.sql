-- D-74 W13 cycle count: tasks (CC-), snapshot lines, recounts (RC-), schedules.
-- CreateEnum
CREATE TYPE "WmsCountType" AS ENUM ('BIN', 'RACK', 'ZONE', 'SKU', 'ABC');

-- CreateEnum
CREATE TYPE "WmsCountStatus" AS ENUM ('SCHEDULED', 'FROZEN', 'IN_PROGRESS', 'VARIANCE', 'RECOUNT', 'PENDING_APPROVAL', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsCountFrequency" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');

CREATE TABLE "warehouse_count_tasks" (
    "id" UUID NOT NULL,
    "countNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "countType" "WmsCountType" NOT NULL,
    "scope" JSONB NOT NULL,
    "scopeLabel" VARCHAR(160) NOT NULL,
    "binIds" UUID[],
    "blind" BOOLEAN NOT NULL DEFAULT true,
    "status" "WmsCountStatus" NOT NULL DEFAULT 'SCHEDULED',
    "counterId" UUID,
    "assignedAt" TIMESTAMP(3),
    "abcClass" VARCHAR(1),
    "dueAt" TIMESTAMP(3),
    "remarks" VARCHAR(500),
    "scheduleId" UUID,
    "frozenAt" TIMESTAMP(3),
    "frozenBy" UUID,
    "startedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "submittedBy" UUID,
    "recountCount" SMALLINT NOT NULL DEFAULT 0,
    "adjustmentId" UUID,
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelReason" VARCHAR(500),
    "createKey" VARCHAR(64),
    "submitKey" VARCHAR(64),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_count_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_count_lines" (
    "id" UUID NOT NULL,
    "countId" UUID NOT NULL,
    "binId" UUID NOT NULL,
    "positionId" UUID,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "ownerType" "WmsOwnerType" NOT NULL,
    "vendorId" UUID,
    "status" "WmsStockStatus" NOT NULL,
    "systemQty" INTEGER NOT NULL,
    "countedQty" INTEGER,
    "recountQty" INTEGER,
    "countedBy" UUID,
    "countedAt" TIMESTAMP(3),
    "unexpected" BOOLEAN NOT NULL DEFAULT false,
    "reasonCode" VARCHAR(40),
    "lineNo" SMALLINT NOT NULL,

    CONSTRAINT "warehouse_count_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_count_recounts" (
    "id" UUID NOT NULL,
    "recountNo" VARCHAR(20) NOT NULL,
    "countId" UUID NOT NULL,
    "lineIds" UUID[],
    "counterId" UUID NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'OPEN',
    "remarks" VARCHAR(500),
    "mediaIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "requestedBy" UUID NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_count_recounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_count_schedules" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "abcClass" VARCHAR(1),
    "zoneId" UUID,
    "frequency" "WmsCountFrequency" NOT NULL,
    "nextCountAt" TIMESTAMP(3) NOT NULL,
    "blind" BOOLEAN NOT NULL DEFAULT true,
    "counterId" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastCountId" UUID,
    "createdBy" UUID NOT NULL,
    "updatedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_count_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_count_tasks_countNo_key" ON "warehouse_count_tasks"("countNo");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_count_tasks_createKey_key" ON "warehouse_count_tasks"("createKey");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_count_tasks_submitKey_key" ON "warehouse_count_tasks"("submitKey");

-- CreateIndex
CREATE INDEX "warehouse_count_tasks_warehouseId_status_createdAt_idx" ON "warehouse_count_tasks"("warehouseId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_count_tasks_counterId_status_idx" ON "warehouse_count_tasks"("counterId", "status");

-- CreateIndex
CREATE INDEX "warehouse_count_tasks_createdAt_idx" ON "warehouse_count_tasks"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_count_lines_countId_binId_idx" ON "warehouse_count_lines"("countId", "binId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_count_lines_countId_lineNo_key" ON "warehouse_count_lines"("countId", "lineNo");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_count_recounts_recountNo_key" ON "warehouse_count_recounts"("recountNo");

-- CreateIndex
CREATE INDEX "warehouse_count_recounts_countId_createdAt_idx" ON "warehouse_count_recounts"("countId", "createdAt");

-- CreateIndex
CREATE INDEX "warehouse_count_schedules_warehouseId_nextCountAt_idx" ON "warehouse_count_schedules"("warehouseId", "nextCountAt");


-- One open recount per count.
CREATE UNIQUE INDEX "warehouse_count_recounts_one_open" ON "warehouse_count_recounts"("countId") WHERE "status" = 'OPEN';
