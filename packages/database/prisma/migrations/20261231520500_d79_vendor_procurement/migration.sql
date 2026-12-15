-- D-79 P6 vendor procurement: quotations, PO papers, dispatches; warehouse PO source key column.
-- AlterTable
ALTER TABLE "warehouse_restock_requests" ADD COLUMN     "sourceRef" VARCHAR(64);

-- CreateTable
CREATE TABLE "vendor_quotations" (
    "id" UUID NOT NULL,
    "quotationNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "source" VARCHAR(10) NOT NULL DEFAULT 'MANUAL',
    "status" VARCHAR(10) NOT NULL DEFAULT 'DRAFT',
    "warehouseId" UUID,
    "validUntil" DATE NOT NULL,
    "note" VARCHAR(500),
    "lineCount" INTEGER NOT NULL DEFAULT 0,
    "valuePaise" BIGINT NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "submittedBy" UUID,
    "submittedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "requiredBy" DATE,
    "poId" UUID,
    "poRequestNo" VARCHAR(20),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_quotations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_quotation_lines" (
    "quotationId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "variantId" UUID NOT NULL,
    "agreementId" UUID NOT NULL,
    "rateId" VARCHAR(40) NOT NULL,
    "item" VARCHAR(160) NOT NULL,
    "unit" VARCHAR(30) NOT NULL,
    "ratePaise" BIGINT NOT NULL,
    "suggestedQty" INTEGER,
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "saleOrReturn" BOOLEAN NOT NULL DEFAULT false,
    "ladder" VARCHAR(40),
    "state" VARCHAR(10) NOT NULL DEFAULT 'SUGGESTED',

    CONSTRAINT "vendor_quotation_lines_pkey" PRIMARY KEY ("quotationId","lineNo")
);

-- CreateTable
CREATE TABLE "vendor_po_documents" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "poId" UUID NOT NULL,
    "dispatchId" UUID,
    "pendingKey" VARCHAR(64),
    "type" VARCHAR(20) NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'UPLOADED',
    "docNo" VARCHAR(40),
    "amountPaise" BIGINT,
    "validUntil" DATE,
    "fileKey" VARCHAR(300) NOT NULL,
    "fileName" VARCHAR(160) NOT NULL,
    "mime" VARCHAR(60) NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" CHAR(64),
    "uploadedBy" UUID NOT NULL,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reason" VARCHAR(500),

    CONSTRAINT "vendor_po_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_dispatches" (
    "id" UUID NOT NULL,
    "dispatchNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "poId" UUID NOT NULL,
    "poNo" VARCHAR(20),
    "warehouseId" UUID NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'PENDING',
    "vehicleRegNo" VARCHAR(16) NOT NULL,
    "driverName" VARCHAR(120) NOT NULL,
    "driverMobile" VARCHAR(16) NOT NULL,
    "loggerId" VARCHAR(40),
    "etaAt" TIMESTAMP(3) NOT NULL,
    "lines" JSONB NOT NULL,
    "units" INTEGER NOT NULL,
    "valuePaise" BIGINT NOT NULL,
    "asnId" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(300),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "vendor_dispatches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vendor_quotations_quotationNo_key" ON "vendor_quotations"("quotationNo");

-- CreateIndex
CREATE INDEX "vendor_quotations_vendorId_createdAt_idx" ON "vendor_quotations"("vendorId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "vendor_quotations_status_submittedAt_idx" ON "vendor_quotations"("status", "submittedAt");

-- CreateIndex
CREATE INDEX "vendor_quotations_poId_idx" ON "vendor_quotations"("poId");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_po_documents_pendingKey_key" ON "vendor_po_documents"("pendingKey");

-- CreateIndex
CREATE INDEX "vendor_po_documents_poId_dispatchId_idx" ON "vendor_po_documents"("poId", "dispatchId");

-- CreateIndex
CREATE INDEX "vendor_po_documents_dispatchId_idx" ON "vendor_po_documents"("dispatchId");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_dispatches_dispatchNo_key" ON "vendor_dispatches"("dispatchNo");

-- CreateIndex
CREATE INDEX "vendor_dispatches_poId_createdAt_idx" ON "vendor_dispatches"("poId", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_dispatches_vendorId_createdAt_idx" ON "vendor_dispatches"("vendorId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "vendor_dispatches_status_createdAt_idx" ON "vendor_dispatches"("status", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_dispatches_asnId_idx" ON "vendor_dispatches"("asnId");

-- AddForeignKey
ALTER TABLE "vendor_quotation_lines" ADD CONSTRAINT "vendor_quotation_lines_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "vendor_quotations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
