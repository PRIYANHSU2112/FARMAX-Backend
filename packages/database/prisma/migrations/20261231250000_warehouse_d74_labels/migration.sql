-- D-74 W7 QR labels: label queue per CN, jobs, parent labels, print jobs, scans, vendor barcode maps.
-- CreateEnum
CREATE TYPE "WmsLabelLevel" AS ENUM ('PALLET', 'CARTON', 'CASE', 'UNIT');

-- CreateEnum
CREATE TYPE "WmsLabelQueueStatus" AS ENUM ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'VOID');

-- CreateEnum
CREATE TYPE "WmsLabelJobStatus" AS ENUM ('GENERATING', 'GENERATED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "WmsLabelStatus" AS ENUM ('ACTIVE', 'BROKEN', 'VOID', 'REPLACED');

-- CreateEnum
CREATE TYPE "WmsPrintJobStatus" AS ENUM ('QUEUED', 'PRINTING', 'DONE', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "warehouse_label_consignments" (
    "receiptId" UUID NOT NULL,
    "cnNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vendorId" UUID,
    "restockRequestId" UUID,
    "poNo" VARCHAR(20),
    "receivingId" UUID,
    "status" "WmsLabelQueueStatus" NOT NULL DEFAULT 'PENDING',
    "hierarchy" JSONB NOT NULL DEFAULT '{}',
    "productCount" INTEGER NOT NULL,
    "totalQty" INTEGER NOT NULL,
    "labelsCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "completedBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "warehouse_label_consignments_pkey" PRIMARY KEY ("receiptId")
);

-- CreateTable
CREATE TABLE "warehouse_label_jobs" (
    "id" UUID NOT NULL,
    "jobNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "receiptId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "batchId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "unitQty" INTEGER NOT NULL,
    "levels" JSONB NOT NULL,
    "counts" JSONB NOT NULL,
    "labelCount" INTEGER NOT NULL,
    "status" "WmsLabelJobStatus" NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(500),
    "idempotencyKey" VARCHAR(64) NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "generatedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "warehouse_label_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_labels" (
    "code" VARCHAR(64) NOT NULL,
    "level" "WmsLabelLevel" NOT NULL,
    "warehouseId" UUID NOT NULL,
    "jobId" UUID NOT NULL,
    "receiptId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "batchId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "parentCode" VARCHAR(64),
    "seq" INTEGER NOT NULL,
    "childCount" INTEGER NOT NULL,
    "unitCount" INTEGER NOT NULL,
    "status" "WmsLabelStatus" NOT NULL DEFAULT 'ACTIVE',
    "printStatus" VARCHAR(12) NOT NULL DEFAULT 'NOT_PRINTED',
    "printCount" INTEGER NOT NULL DEFAULT 0,
    "scanStatus" VARCHAR(12) NOT NULL DEFAULT 'NOT_SCANNED',
    "lastScannedAt" TIMESTAMP(3),
    "replacesCode" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_labels_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "warehouse_label_print_jobs" (
    "id" UUID NOT NULL,
    "printNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "labelJobId" UUID,
    "receiptId" UUID,
    "codes" TEXT[],
    "format" VARCHAR(4) NOT NULL,
    "printerId" VARCHAR(64),
    "total" INTEGER NOT NULL,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "printed" INTEGER NOT NULL DEFAULT 0,
    "status" "WmsPrintJobStatus" NOT NULL DEFAULT 'QUEUED',
    "error" VARCHAR(200),
    "reprintOf" UUID,
    "reason" VARCHAR(300),
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "warehouse_label_print_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_label_scans" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "code" VARCHAR(64) NOT NULL,
    "level" "WmsLabelLevel",
    "result" VARCHAR(10) NOT NULL,
    "reason" VARCHAR(24),
    "receiptId" UUID,
    "expectedReceiptId" UUID,
    "scannedBy" UUID,
    "scannedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_label_scans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_barcode_maps" (
    "id" UUID NOT NULL,
    "vendorBarcode" VARCHAR(64) NOT NULL,
    "variantId" UUID NOT NULL,
    "vendorId" UUID,
    "status" VARCHAR(8) NOT NULL DEFAULT 'ACTIVE',
    "note" VARCHAR(300),
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retiredAt" TIMESTAMP(3),
    "retiredBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "warehouse_barcode_maps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "warehouse_label_consignments_warehouseId_status_createdAt_idx" ON "warehouse_label_consignments"("warehouseId", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_label_consignments_cnNo_idx" ON "warehouse_label_consignments"("cnNo");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_label_jobs_jobNo_key" ON "warehouse_label_jobs"("jobNo");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_label_jobs_idempotencyKey_key" ON "warehouse_label_jobs"("idempotencyKey");

-- CreateIndex
CREATE INDEX "warehouse_label_jobs_warehouseId_createdAt_idx" ON "warehouse_label_jobs"("warehouseId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_label_jobs_receiptId_lineNo_idx" ON "warehouse_label_jobs"("receiptId", "lineNo");

-- CreateIndex
CREATE INDEX "warehouse_labels_jobId_level_seq_idx" ON "warehouse_labels"("jobId", "level", "seq");

-- CreateIndex
CREATE INDEX "warehouse_labels_parentCode_idx" ON "warehouse_labels"("parentCode");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_label_print_jobs_printNo_key" ON "warehouse_label_print_jobs"("printNo");

-- CreateIndex
CREATE INDEX "warehouse_label_print_jobs_warehouseId_createdAt_idx" ON "warehouse_label_print_jobs"("warehouseId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_label_print_jobs_labelJobId_idx" ON "warehouse_label_print_jobs"("labelJobId");

-- CreateIndex
CREATE INDEX "warehouse_label_print_jobs_codes_idx" ON "warehouse_label_print_jobs" USING GIN ("codes");

-- CreateIndex
CREATE INDEX "warehouse_label_scans_warehouseId_scannedAt_idx" ON "warehouse_label_scans"("warehouseId", "scannedAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_label_scans_code_scannedAt_idx" ON "warehouse_label_scans"("code", "scannedAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_barcode_maps_variantId_idx" ON "warehouse_barcode_maps"("variantId");

-- CreateIndex
CREATE INDEX "warehouse_barcode_maps_vendorBarcode_idx" ON "warehouse_barcode_maps"("vendorBarcode");

-- One open job (GENERATING / GENERATED) per CN line.
CREATE UNIQUE INDEX "warehouse_label_jobs_open_line_key" ON "warehouse_label_jobs"("receiptId", "lineNo") WHERE "status" IN ('GENERATING', 'GENERATED');

-- One ACTIVE map per vendor barcode.
CREATE UNIQUE INDEX "warehouse_barcode_maps_active_key" ON "warehouse_barcode_maps"("vendorBarcode") WHERE "status" = 'ACTIVE';
