-- D-77 W14: quality holds, investigations, write-offs, returns to vendor.
-- CreateEnum
CREATE TYPE "WmsHoldStatus" AS ENUM ('ACTIVE', 'UNDER_INVESTIGATION', 'DISPOSITION_PENDING', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsInvestigationStatus" AS ENUM ('OPEN', 'SUBMITTED', 'DECIDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsWriteOffStatus" AS ENUM ('DRAFT', 'PENDING_QA', 'PENDING_FINANCE', 'APPROVED', 'POSTED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsVendorReturnStatus" AS ENUM ('DRAFT', 'APPROVED', 'DISPATCHED', 'CLOSED', 'CANCELLED');

-- CreateTable
CREATE TABLE "warehouse_quality_holds" (
    "id" UUID NOT NULL,
    "holdNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "binId" UUID,
    "qty" INTEGER NOT NULL,
    "positions" JSONB NOT NULL,
    "reasonCode" VARCHAR(30) NOT NULL,
    "source" VARCHAR(12) NOT NULL DEFAULT 'MANUAL',
    "sourceRef" VARCHAR(40),
    "notes" VARCHAR(500) NOT NULL,
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "WmsHoldStatus" NOT NULL DEFAULT 'ACTIVE',
    "investigationId" UUID,
    "dispositionType" VARCHAR(10),
    "dispositionId" UUID,
    "outcome" VARCHAR(10),
    "exceptionId" UUID,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedBy" UUID,
    "closedAt" TIMESTAMP(3),
    "closeReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_quality_holds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_investigations" (
    "id" UUID NOT NULL,
    "qiNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "source" VARCHAR(12) NOT NULL,
    "sourceId" UUID NOT NULL,
    "batchId" UUID,
    "status" "WmsInvestigationStatus" NOT NULL DEFAULT 'OPEN',
    "checklist" JSONB NOT NULL DEFAULT '[]',
    "findings" VARCHAR(2000),
    "rootCause" VARCHAR(60),
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "decision" VARCHAR(10),
    "decisionNote" VARCHAR(500),
    "openedBy" UUID NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittedBy" UUID,
    "submittedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_investigations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_write_offs" (
    "id" UUID NOT NULL,
    "woNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "source" VARCHAR(10) NOT NULL,
    "sourceId" UUID,
    "reasonCode" VARCHAR(20) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "qty" INTEGER NOT NULL,
    "valuePaise" BIGINT NOT NULL,
    "vendorBornePaise" BIGINT NOT NULL DEFAULT 0,
    "manualCost" BOOLEAN NOT NULL DEFAULT false,
    "status" "WmsWriteOffStatus" NOT NULL DEFAULT 'DRAFT',
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "certificateKey" VARCHAR(300),
    "approvalTier" SMALLINT,
    "requiredPermission" VARCHAR(60),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittedBy" UUID,
    "submittedAt" TIMESTAMP(3),
    "qaBy" UUID,
    "qaAt" TIMESTAMP(3),
    "financeBy" UUID,
    "financeAt" TIMESTAMP(3),
    "postedBy" UUID,
    "postedAt" TIMESTAMP(3),
    "rejectedBy" UUID,
    "rejectedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(500),
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_write_offs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_write_off_lines" (
    "writeOffId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "positionId" UUID NOT NULL,
    "fromStatus" VARCHAR(12) NOT NULL,
    "ownerType" "WmsOwnerType" NOT NULL,
    "vendorId" UUID,
    "qty" INTEGER NOT NULL,
    "unitCostPaise" BIGINT NOT NULL,
    "costBasis" VARCHAR(10) NOT NULL,
    "valuePaise" BIGINT NOT NULL,
    "borneBy" VARCHAR(6) NOT NULL,

    CONSTRAINT "warehouse_write_off_lines_pkey" PRIMARY KEY ("writeOffId","lineNo")
);

-- CreateTable
CREATE TABLE "warehouse_vendor_returns" (
    "id" UUID NOT NULL,
    "rtvNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "source" VARCHAR(12) NOT NULL,
    "sourceId" UUID,
    "reason" VARCHAR(500) NOT NULL,
    "status" "WmsVendorReturnStatus" NOT NULL DEFAULT 'DRAFT',
    "qty" INTEGER NOT NULL,
    "valuePaise" BIGINT NOT NULL,
    "debitNoteId" UUID,
    "ewayNo" VARCHAR(12),
    "vendorRef" VARCHAR(60),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedBy" UUID,
    "approvedAt" TIMESTAMP(3),
    "dispatchedBy" UUID,
    "dispatchedAt" TIMESTAMP(3),
    "closedBy" UUID,
    "closedAt" TIMESTAMP(3),
    "closeNote" VARCHAR(500),
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_vendor_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_vendor_return_lines" (
    "vendorReturnId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "positionId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "fromStatus" VARCHAR(12) NOT NULL,
    "qty" INTEGER NOT NULL,
    "unitCostPaise" BIGINT NOT NULL,

    CONSTRAINT "warehouse_vendor_return_lines_pkey" PRIMARY KEY ("vendorReturnId","lineNo")
);

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_quality_holds_holdNo_key" ON "warehouse_quality_holds"("holdNo");

-- CreateIndex
CREATE INDEX "warehouse_quality_holds_warehouseId_status_createdAt_idx" ON "warehouse_quality_holds"("warehouseId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_quality_holds_batchId_status_idx" ON "warehouse_quality_holds"("batchId", "status");

-- CreateIndex
CREATE INDEX "warehouse_quality_holds_dispositionId_idx" ON "warehouse_quality_holds"("dispositionId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_investigations_qiNo_key" ON "warehouse_investigations"("qiNo");

-- CreateIndex
CREATE INDEX "warehouse_investigations_warehouseId_status_openedAt_idx" ON "warehouse_investigations"("warehouseId", "status", "openedAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_investigations_source_sourceId_idx" ON "warehouse_investigations"("source", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_write_offs_woNo_key" ON "warehouse_write_offs"("woNo");

-- CreateIndex
CREATE INDEX "warehouse_write_offs_warehouseId_status_createdAt_idx" ON "warehouse_write_offs"("warehouseId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_write_offs_source_sourceId_idx" ON "warehouse_write_offs"("source", "sourceId");

-- CreateIndex
CREATE INDEX "warehouse_write_off_lines_positionId_idx" ON "warehouse_write_off_lines"("positionId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_vendor_returns_rtvNo_key" ON "warehouse_vendor_returns"("rtvNo");

-- CreateIndex
CREATE INDEX "warehouse_vendor_returns_warehouseId_status_createdAt_idx" ON "warehouse_vendor_returns"("warehouseId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_vendor_returns_vendorId_createdAt_idx" ON "warehouse_vendor_returns"("vendorId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_vendor_returns_source_sourceId_idx" ON "warehouse_vendor_returns"("source", "sourceId");

-- CreateIndex
CREATE INDEX "warehouse_vendor_return_lines_positionId_idx" ON "warehouse_vendor_return_lines"("positionId");

-- AddForeignKey
ALTER TABLE "warehouse_write_off_lines" ADD CONSTRAINT "warehouse_write_off_lines_writeOffId_fkey" FOREIGN KEY ("writeOffId") REFERENCES "warehouse_write_offs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "warehouse_vendor_return_lines" ADD CONSTRAINT "warehouse_vendor_return_lines_vendorReturnId_fkey" FOREIGN KEY ("vendorReturnId") REFERENCES "warehouse_vendor_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One open investigation per source (a cancelled one can be reopened).
CREATE UNIQUE INDEX "warehouse_investigations_open_source_key" ON "warehouse_investigations"("source", "sourceId") WHERE "status" <> 'CANCELLED';

-- Return to vendor takes quarantined / expired / damaged stock out of the warehouse.
INSERT INTO "warehouse_status_transitions"
  ("fromStatus", "toStatus", "requiredEvent", "roleLabel", "permissionKey", "systemOnly", "sortOrder", "updatedAt") VALUES
  ('QUARANTINED', 'DISPATCHED', 'Return to vendor dispatched', 'System', NULL, true, 320, now()),
  ('EXPIRED',     'DISPATCHED', 'Return to vendor dispatched', 'System', NULL, true, 330, now()),
  ('DAMAGED',     'DISPATCHED', 'Return to vendor dispatched', 'System', NULL, true, 340, now())
ON CONFLICT DO NOTHING;
