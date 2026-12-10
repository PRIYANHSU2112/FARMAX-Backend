-- D-74 Phase 1 inbound: receiving W6 tables, CN/GRN columns, PO prices, gate W5 fields.
-- CreateEnum
CREATE TYPE "WmsReceivingStatus" AS ENUM ('QUEUED', 'CHALLAN', 'COUNTING', 'REVIEW', 'RECEIVED', 'INSPECTED', 'GRN_POSTED', 'CANCELLED', 'VOID');

-- CreateEnum
CREATE TYPE "WmsReceivingMode" AS ENUM ('STANDARD', 'BLIND');

-- CreateEnum
CREATE TYPE "WmsVarianceType" AS ENUM ('SHORT', 'EXCESS', 'DAMAGED', 'UNPLANNED', 'QUALITY');

-- CreateEnum
CREATE TYPE "WmsVarianceStatus" AS ENUM ('OPEN', 'PENDING_APPROVAL', 'APPROVED', 'RESOLVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsDebitNoteStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsDisposalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "warehouse_asn_lines" ADD COLUMN     "description" VARCHAR(300),
ADD COLUMN     "ownerType" "WmsOwnerType",
ADD COLUMN     "uom" VARCHAR(20);

-- AlterTable
ALTER TABLE "warehouse_asns" ADD COLUMN     "awaitingDocuments" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "carrierName" VARCHAR(120),
ADD COLUMN     "driverMobile" VARCHAR(16),
ADD COLUMN     "driverName" VARCHAR(120),
ADD COLUMN     "is3pl" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "sourceLocation" VARCHAR(160),
ADD COLUMN     "transportType" VARCHAR(20);

-- AlterTable
ALTER TABLE "warehouse_gate_documents" ADD COLUMN     "asnId" UUID;

-- AlterTable
ALTER TABLE "warehouse_gate_entries" ADD COLUMN     "driverLicenceValidUntil" DATE,
ADD COLUMN     "reeferTempC" DECIMAL(5,1);

-- AlterTable
ALTER TABLE "warehouse_receipt_lines" ADD COLUMN     "grnAcceptedQty" INTEGER;

-- AlterTable
ALTER TABLE "warehouse_receipts" ADD COLUMN     "grnNo" VARCHAR(20),
ADD COLUMN     "grnPostedAt" TIMESTAMP(3),
ADD COLUMN     "grnPostedBy" UUID;

-- AlterTable
ALTER TABLE "warehouse_restock_lines" ADD COLUMN     "acceptedQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "gstRate" DECIMAL(5,2),
ADD COLUMN     "hsnCode" VARCHAR(10),
ADD COLUMN     "lineTotal" DECIMAL(14,2),
ADD COLUMN     "unitPrice" DECIMAL(14,2);

-- AlterTable
ALTER TABLE "warehouse_restock_requests" ADD COLUMN     "closeReason" VARCHAR(500),
ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closedBy" UUID,
ADD COLUMN     "poIssuedAt" TIMESTAMP(3),
ADD COLUMN     "poNo" VARCHAR(20),
ADD COLUMN     "subtotal" DECIMAL(14,2),
ADD COLUMN     "taxTotal" DECIMAL(14,2),
ADD COLUMN     "total" DECIMAL(14,2);

CREATE TABLE "warehouse_receivings" (
    "id" UUID NOT NULL,
    "rcvNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "gateEntryId" UUID,
    "shipmentId" UUID,
    "asnId" UUID,
    "restockRequestId" UUID,
    "vendorId" UUID,
    "mode" "WmsReceivingMode" NOT NULL DEFAULT 'STANDARD',
    "status" "WmsReceivingStatus" NOT NULL DEFAULT 'QUEUED',
    "challanNo" VARCHAR(40),
    "challanDate" DATE,
    "challanMediaId" UUID,
    "dockCode" VARCHAR(20),
    "stagingAreaId" UUID,
    "blindSubmittedAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "confirmedBy" UUID,
    "confirmKey" VARCHAR(64),
    "inspectionNo" VARCHAR(20),
    "inspectionResult" VARCHAR(10),
    "inspectionChecks" JSONB,
    "inspectionRemarks" VARCHAR(500),
    "inspectedAt" TIMESTAMP(3),
    "inspectedBy" UUID,
    "grnPostedAt" TIMESTAMP(3),
    "grnPostedBy" UUID,
    "grnKey" VARCHAR(64),
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_receivings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_receiving_lines" (
    "receivingId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "restockRequestId" UUID,
    "variantId" UUID NOT NULL,
    "batchNo" VARCHAR(40),
    "mfgDate" DATE,
    "expiryDate" DATE,
    "expectedQty" INTEGER NOT NULL DEFAULT 0,
    "countedQty" INTEGER NOT NULL DEFAULT 0,
    "damagedQty" INTEGER NOT NULL DEFAULT 0,
    "ownerType" "WmsOwnerType",
    "vendorId" UUID,
    "mediaIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "remarks" VARCHAR(500),
    "receiptId" UUID,
    "receiptLineNo" INTEGER,

    CONSTRAINT "warehouse_receiving_lines_pkey" PRIMARY KEY ("receivingId","lineNo")
);

CREATE TABLE "warehouse_receiving_scans" (
    "id" UUID NOT NULL,
    "receivingId" UUID NOT NULL,
    "code" VARCHAR(80) NOT NULL,
    "variantId" UUID,
    "batchNo" VARCHAR(40),
    "qty" INTEGER NOT NULL,
    "stagingCode" VARCHAR(20),
    "voidedAt" TIMESTAMP(3),
    "voidedBy" UUID,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_receiving_scans_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_receiving_variances" (
    "id" UUID NOT NULL,
    "varNo" VARCHAR(20) NOT NULL,
    "receivingId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vendorId" UUID,
    "lineNo" INTEGER NOT NULL,
    "variantId" UUID NOT NULL,
    "type" "WmsVarianceType" NOT NULL,
    "qty" INTEGER NOT NULL,
    "value" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "status" "WmsVarianceStatus" NOT NULL DEFAULT 'OPEN',
    "reasonCode" VARCHAR(30),
    "note" VARCHAR(500),
    "mediaIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "approvalTier" SMALLINT,
    "requiredPermission" VARCHAR(60),
    "submittedAt" TIMESTAMP(3),
    "submittedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "rejectionNote" VARCHAR(500),
    "vendorResponse" VARCHAR(500),
    "vendorRespondedAt" TIMESTAMP(3),
    "resolution" VARCHAR(20),
    "debitNoteId" UUID,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_receiving_variances_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_debit_notes" (
    "id" UUID NOT NULL,
    "dnNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "receivingId" UUID,
    "gateEntryId" UUID,
    "restockRequestId" UUID,
    "status" "WmsDebitNoteStatus" NOT NULL DEFAULT 'DRAFT',
    "reason" VARCHAR(500),
    "subtotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "taxTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "approvalTier" SMALLINT,
    "requiredPermission" VARCHAR(60),
    "submittedAt" TIMESTAMP(3),
    "submittedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "rejectionNote" VARCHAR(500),
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_debit_notes_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_debit_note_lines" (
    "debitNoteId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "variantId" UUID,
    "description" VARCHAR(200) NOT NULL,
    "qty" INTEGER NOT NULL,
    "rate" DECIMAL(14,2) NOT NULL,
    "gstRate" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "amount" DECIMAL(14,2) NOT NULL,
    "tax" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "warehouse_debit_note_lines_pkey" PRIMARY KEY ("debitNoteId","lineNo")
);

CREATE TABLE "warehouse_receiving_disposals" (
    "id" UUID NOT NULL,
    "dspNo" VARCHAR(20) NOT NULL,
    "receivingId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "status" "WmsDisposalStatus" NOT NULL DEFAULT 'PENDING',
    "action" VARCHAR(12) NOT NULL DEFAULT 'WRITE_OFF',
    "reasonCode" VARCHAR(30) NOT NULL,
    "note" VARCHAR(500),
    "mediaIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "lines" JSONB NOT NULL,
    "totalQty" INTEGER NOT NULL,
    "approvalTier" SMALLINT,
    "requiredPermission" VARCHAR(60),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decisionNote" VARCHAR(500),

    CONSTRAINT "warehouse_receiving_disposals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "warehouse_receivings_rcvNo_key" ON "warehouse_receivings"("rcvNo");

CREATE UNIQUE INDEX "warehouse_receivings_confirmKey_key" ON "warehouse_receivings"("confirmKey");

CREATE UNIQUE INDEX "warehouse_receivings_grnKey_key" ON "warehouse_receivings"("grnKey");

CREATE INDEX "warehouse_receivings_warehouseId_status_createdAt_idx" ON "warehouse_receivings"("warehouseId", "status", "createdAt" DESC);

CREATE INDEX "warehouse_receivings_warehouseId_createdAt_idx" ON "warehouse_receivings"("warehouseId", "createdAt" DESC);

CREATE INDEX "warehouse_receivings_vendorId_createdAt_idx" ON "warehouse_receivings"("vendorId", "createdAt" DESC);

CREATE INDEX "warehouse_receiving_scans_receivingId_createdAt_idx" ON "warehouse_receiving_scans"("receivingId", "createdAt");

CREATE UNIQUE INDEX "warehouse_receiving_variances_varNo_key" ON "warehouse_receiving_variances"("varNo");

CREATE INDEX "warehouse_receiving_variances_warehouseId_status_createdAt_idx" ON "warehouse_receiving_variances"("warehouseId", "status", "createdAt" DESC);

CREATE INDEX "warehouse_receiving_variances_vendorId_createdAt_idx" ON "warehouse_receiving_variances"("vendorId", "createdAt" DESC);

CREATE INDEX "warehouse_receiving_variances_debitNoteId_idx" ON "warehouse_receiving_variances"("debitNoteId");

CREATE UNIQUE INDEX "warehouse_receiving_variances_receivingId_lineNo_type_key" ON "warehouse_receiving_variances"("receivingId", "lineNo", "type");

CREATE UNIQUE INDEX "warehouse_debit_notes_dnNo_key" ON "warehouse_debit_notes"("dnNo");

CREATE INDEX "warehouse_debit_notes_warehouseId_status_createdAt_idx" ON "warehouse_debit_notes"("warehouseId", "status", "createdAt" DESC);

CREATE INDEX "warehouse_debit_notes_vendorId_createdAt_idx" ON "warehouse_debit_notes"("vendorId", "createdAt" DESC);

CREATE INDEX "warehouse_debit_notes_receivingId_idx" ON "warehouse_debit_notes"("receivingId");

CREATE UNIQUE INDEX "warehouse_receiving_disposals_dspNo_key" ON "warehouse_receiving_disposals"("dspNo");

CREATE INDEX "warehouse_receiving_disposals_warehouseId_status_createdAt_idx" ON "warehouse_receiving_disposals"("warehouseId", "status", "createdAt" DESC);

CREATE INDEX "warehouse_receiving_disposals_receivingId_idx" ON "warehouse_receiving_disposals"("receivingId");
-- AddForeignKey
ALTER TABLE "warehouse_receiving_lines" ADD CONSTRAINT "warehouse_receiving_lines_receivingId_fkey" FOREIGN KEY ("receivingId") REFERENCES "warehouse_receivings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "warehouse_debit_note_lines" ADD CONSTRAINT "warehouse_debit_note_lines_debitNoteId_fkey" FOREIGN KEY ("debitNoteId") REFERENCES "warehouse_debit_notes"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- One receiving per gate entry.
CREATE UNIQUE INDEX "warehouse_receivings_gateEntryId_key" ON "warehouse_receivings"("gateEntryId") WHERE "gateEntryId" IS NOT NULL;

-- Quantity guards.
ALTER TABLE "warehouse_receiving_lines" ADD CONSTRAINT "warehouse_receiving_lines_qty_check"
  CHECK ("expectedQty" >= 0 AND "countedQty" >= 0 AND "damagedQty" >= 0 AND "damagedQty" <= "countedQty");
ALTER TABLE "warehouse_receiving_scans" ADD CONSTRAINT "warehouse_receiving_scans_qty_check" CHECK ("qty" > 0);
ALTER TABLE "warehouse_receiving_variances" ADD CONSTRAINT "warehouse_receiving_variances_qty_check" CHECK ("qty" > 0 AND "value" >= 0);
ALTER TABLE "warehouse_debit_notes" ADD CONSTRAINT "warehouse_debit_notes_totals_check"
  CHECK ("subtotal" >= 0 AND "taxTotal" >= 0 AND "total" >= 0);
ALTER TABLE "warehouse_debit_note_lines" ADD CONSTRAINT "warehouse_debit_note_lines_check"
  CHECK ("qty" > 0 AND "rate" >= 0 AND "gstRate" >= 0 AND "gstRate" <= 100 AND "kind" IN ('ITEM', 'HANDLING'));
ALTER TABLE "warehouse_receiving_disposals" ADD CONSTRAINT "warehouse_receiving_disposals_qty_check" CHECK ("totalQty" > 0);
ALTER TABLE "warehouse_receipt_lines" ADD CONSTRAINT "warehouse_receipt_lines_grn_check"
  CHECK ("grnAcceptedQty" IS NULL OR ("grnAcceptedQty" >= 0 AND "grnAcceptedQty" <= "qty"));
ALTER TABLE "warehouse_restock_lines" ADD CONSTRAINT "warehouse_restock_lines_price_check"
  CHECK ("acceptedQty" >= 0 AND ("unitPrice" IS NULL OR "unitPrice" >= 0) AND ("gstRate" IS NULL OR ("gstRate" >= 0 AND "gstRate" <= 100)));
ALTER TABLE "warehouse_gate_entries" ADD CONSTRAINT "warehouse_gate_entries_reefer_check"
  CHECK ("reeferTempC" IS NULL OR ("reeferTempC" >= -40 AND "reeferTempC" <= 60));

-- Backfill (D-74 §13): approved / partly or fully received PROCUREMENT requests are POs; numbers in
-- approval order per IST month from the shared sequence (prices stay null).
WITH po AS (
  SELECT "id", "createdAt",
         to_char((COALESCE("decidedAt", "createdAt") AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata', 'YYMM')::int AS "period"
  FROM "warehouse_restock_requests"
  WHERE "type" = 'PROCUREMENT' AND "poNo" IS NULL
    AND "status" IN ('APPROVED', 'PARTIALLY_RECEIVED', 'RECEIVED')
), numbered AS (
  SELECT po."id", po."period",
         COALESCE(s."last", 0) + row_number() OVER (PARTITION BY po."period" ORDER BY po."createdAt", po."id") AS "n"
  FROM po LEFT JOIN "warehouse_sequences" s ON s."kind" = 'PO' AND s."period" = po."period"
), upd AS (
  UPDATE "warehouse_restock_requests" r
     SET "poNo" = 'PO-' || lpad(numbered."period"::text, 4, '0') || '-' || lpad(numbered."n"::text, 4, '0'),
         "poIssuedAt" = COALESCE(r."decidedAt", r."createdAt")
    FROM numbered WHERE r."id" = numbered."id"
  RETURNING numbered."period", numbered."n"
)
INSERT INTO "warehouse_sequences" ("kind", "period", "last")
SELECT 'PO', "period", max("n") FROM upd GROUP BY "period"
ON CONFLICT ("kind", "period") DO UPDATE SET "last" = GREATEST("warehouse_sequences"."last", EXCLUDED."last");

-- Legacy receipts count as posted (accounting = physical): pending / rejected already default 0.
