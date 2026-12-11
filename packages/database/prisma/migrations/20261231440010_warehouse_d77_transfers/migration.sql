-- D-77 W12 / W21.08: transfer scans, documents, claims, lanes, replenishment suggestions, warehouse GSTIN.
-- CreateEnum
CREATE TYPE "WmsTransferClaimStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterTable
ALTER TABLE "warehouse_transfer_lines" ADD COLUMN     "claimedQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "scannedInQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "scannedOutQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "shortOutQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "sourcePositionId" UUID;

-- AlterTable
ALTER TABLE "warehouse_transfers" ADD COLUMN     "cancelReason" VARCHAR(500),
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledBy" UUID,
ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "completedBy" UUID,
ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "origin" VARCHAR(10) NOT NULL DEFAULT 'MANUAL',
ADD COLUMN     "reason" VARCHAR(500);

-- AlterTable
ALTER TABLE "warehouse_warehouses" ADD COLUMN     "gstin" VARCHAR(15);

-- CreateTable
CREATE TABLE "warehouse_transfer_scans" (
    "id" UUID NOT NULL,
    "transferId" UUID NOT NULL,
    "stage" VARCHAR(3) NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "code" VARCHAR(80) NOT NULL,
    "unitKey" VARCHAR(80) NOT NULL,
    "qty" INTEGER NOT NULL,
    "scannedBy" UUID NOT NULL,
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_transfer_scans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_transfer_docs" (
    "id" UUID NOT NULL,
    "transferId" UUID NOT NULL,
    "kind" VARCHAR(3) NOT NULL,
    "docNo" VARCHAR(20) NOT NULL,
    "sourceGstin" VARCHAR(15) NOT NULL,
    "destGstin" VARCHAR(15) NOT NULL,
    "treatment" VARCHAR(12) NOT NULL,
    "valuePaise" BIGINT NOT NULL,
    "taxPaise" BIGINT NOT NULL DEFAULT 0,
    "lines" JSONB NOT NULL,
    "ewayRequired" BOOLEAN NOT NULL,
    "ewayNo" VARCHAR(12),
    "status" VARCHAR(10) NOT NULL DEFAULT 'ISSUED',
    "issuedBy" UUID NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelReason" VARCHAR(500),
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),

    CONSTRAINT "warehouse_transfer_docs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_transfer_claims" (
    "id" UUID NOT NULL,
    "claimNo" VARCHAR(20) NOT NULL,
    "transferId" UUID NOT NULL,
    "status" "WmsTransferClaimStatus" NOT NULL DEFAULT 'DRAFT',
    "liableParty" VARCHAR(12) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "auto" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" UUID,
    "submittedBy" UUID,
    "submittedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_transfer_claims_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_transfer_claim_lines" (
    "claimId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "type" VARCHAR(8) NOT NULL,
    "qty" INTEGER NOT NULL,

    CONSTRAINT "warehouse_transfer_claim_lines_pkey" PRIMARY KEY ("claimId","lineNo","type")
);

-- CreateTable
CREATE TABLE "warehouse_transfer_lanes" (
    "id" UUID NOT NULL,
    "sourceWarehouseId" UUID NOT NULL,
    "destWarehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "sourceMinQty" INTEGER NOT NULL,
    "destReorderPoint" INTEGER NOT NULL,
    "destTargetQty" INTEGER NOT NULL,
    "ruleType" VARCHAR(14) NOT NULL,
    "coverDays" INTEGER NOT NULL DEFAULT 14,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_transfer_lanes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_replenishment_suggestions" (
    "id" UUID NOT NULL,
    "laneId" UUID NOT NULL,
    "runDate" DATE NOT NULL,
    "sourceWarehouseId" UUID NOT NULL,
    "destWarehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "destAvailable" INTEGER NOT NULL,
    "inboundQty" INTEGER NOT NULL,
    "sourceAvailable" INTEGER NOT NULL,
    "targetQty" INTEGER NOT NULL,
    "suggestedQty" INTEGER NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "flagReason" VARCHAR(500),
    "restockRequestId" UUID,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_replenishment_suggestions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "warehouse_transfer_scans_transferId_stage_lineNo_idx" ON "warehouse_transfer_scans"("transferId", "stage", "lineNo");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_transfer_scans_transferId_stage_unitKey_key" ON "warehouse_transfer_scans"("transferId", "stage", "unitKey");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_transfer_docs_docNo_key" ON "warehouse_transfer_docs"("docNo");

-- CreateIndex
CREATE INDEX "warehouse_transfer_docs_transferId_issuedAt_idx" ON "warehouse_transfer_docs"("transferId", "issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_transfer_claims_claimNo_key" ON "warehouse_transfer_claims"("claimNo");

-- CreateIndex
CREATE INDEX "warehouse_transfer_claims_status_createdAt_idx" ON "warehouse_transfer_claims"("status", "createdAt");

-- CreateIndex
CREATE INDEX "warehouse_transfer_claims_transferId_idx" ON "warehouse_transfer_claims"("transferId");

-- CreateIndex
CREATE INDEX "warehouse_transfer_lanes_destWarehouseId_active_idx" ON "warehouse_transfer_lanes"("destWarehouseId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_transfer_lanes_sourceWarehouseId_destWarehouseId__key" ON "warehouse_transfer_lanes"("sourceWarehouseId", "destWarehouseId", "variantId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_replenishment_suggestions_restockRequestId_key" ON "warehouse_replenishment_suggestions"("restockRequestId");

-- CreateIndex
CREATE INDEX "warehouse_replenishment_suggestions_destWarehouseId_status__idx" ON "warehouse_replenishment_suggestions"("destWarehouseId", "status", "runDate");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_replenishment_suggestions_laneId_runDate_key" ON "warehouse_replenishment_suggestions"("laneId", "runDate");

-- AddForeignKey
ALTER TABLE "warehouse_transfer_claim_lines" ADD CONSTRAINT "warehouse_transfer_claim_lines_claimId_fkey" FOREIGN KEY ("claimId") REFERENCES "warehouse_transfer_claims"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Existing transfers: created when they were dispatched.
UPDATE "warehouse_transfers" SET "createdAt" = "dispatchedAt";

-- One ISSUED challan / invoice per transfer (a cancelled one may be re-issued).
CREATE UNIQUE INDEX "warehouse_transfer_docs_issued_key" ON "warehouse_transfer_docs"("transferId") WHERE "status" = 'ISSUED';

-- Issued documents are immutable: only the cancel columns change, and the e-way number is set once.
CREATE OR REPLACE FUNCTION warehouse_transfer_doc_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'transfer documents cannot be deleted';
  END IF;
  IF (NEW."transferId", NEW."kind", NEW."docNo", NEW."sourceGstin", NEW."destGstin", NEW."treatment",
      NEW."valuePaise", NEW."taxPaise", NEW."lines", NEW."ewayRequired", NEW."issuedBy", NEW."issuedAt")
     IS DISTINCT FROM
     (OLD."transferId", OLD."kind", OLD."docNo", OLD."sourceGstin", OLD."destGstin", OLD."treatment",
      OLD."valuePaise", OLD."taxPaise", OLD."lines", OLD."ewayRequired", OLD."issuedBy", OLD."issuedAt")
     OR (OLD."ewayNo" IS NOT NULL AND NEW."ewayNo" IS DISTINCT FROM OLD."ewayNo")
     OR (OLD."status" = 'CANCELLED' AND NEW."status" <> 'CANCELLED') THEN
    RAISE EXCEPTION 'transfer document % is immutable', OLD."docNo";
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "warehouse_transfer_docs_immutable" BEFORE UPDATE OR DELETE ON "warehouse_transfer_docs"
  FOR EACH ROW EXECUTE FUNCTION warehouse_transfer_doc_guard();

-- Lifecycle: a cancelled pick / short scan-out goes back on the shelf; an approved transit claim books
-- the short / damaged units as DAMAGED at the destination (written off in the same command).
INSERT INTO "warehouse_status_transitions"
  ("fromStatus", "toStatus", "requiredEvent", "roleLabel", "permissionKey", "systemOnly", "sortOrder", "updatedAt") VALUES
  ('IN_TRANSIT', 'AVAILABLE', 'Transfer cancelled / short before departure', 'System', NULL, true, 300, now()),
  ('IN_TRANSIT', 'DAMAGED',   'Transit claim approved',                       'System', NULL, true, 310, now())
ON CONFLICT DO NOTHING;
