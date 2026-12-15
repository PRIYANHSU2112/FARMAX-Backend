-- D-78 D5: supplier invoice per posted GRN; warehouse captures, finance verifies and posts.
CREATE TABLE "warehouse_supplier_invoices" (
    "id" UUID NOT NULL,
    "docNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "receivingId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "vendorName" VARCHAR(120),
    "rcvNo" VARCHAR(20) NOT NULL,
    "grnNos" TEXT[] NOT NULL DEFAULT '{}',
    "invoiceNo" VARCHAR(40) NOT NULL,
    "invoiceDate" DATE NOT NULL,
    "lines" JSONB NOT NULL,
    "taxablePaise" BIGINT NOT NULL,
    "taxPaise" BIGINT NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "grnValuePaise" BIGINT,
    "hasDiscrepancy" BOOLEAN NOT NULL DEFAULT false,
    "documents" JSONB NOT NULL DEFAULT '[]',
    "history" JSONB NOT NULL DEFAULT '[]',
    "status" VARCHAR(12) NOT NULL DEFAULT 'PENDING',
    "capturedBy" UUID NOT NULL,
    "capturedAt" TIMESTAMP(3) NOT NULL,
    "verifiedBy" UUID,
    "verifiedAt" TIMESTAMP(3),
    "verifyNote" VARCHAR(500),
    "postedBy" UUID,
    "postedAt" TIMESTAMP(3),
    "rejectedBy" UUID,
    "rejectedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(500),
    "createKey" VARCHAR(64),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_supplier_invoices_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "warehouse_supplier_invoices_status_check" CHECK ("status" IN ('PENDING', 'VERIFIED', 'POSTED', 'REJECTED')),
    CONSTRAINT "warehouse_supplier_invoices_amounts_check" CHECK ("taxablePaise" >= 0 AND "taxPaise" >= 0 AND "totalPaise" = "taxablePaise" + "taxPaise")
);
CREATE UNIQUE INDEX "warehouse_supplier_invoices_docNo_key" ON "warehouse_supplier_invoices"("docNo");
CREATE UNIQUE INDEX "warehouse_supplier_invoices_receivingId_key" ON "warehouse_supplier_invoices"("receivingId");
CREATE UNIQUE INDEX "warehouse_supplier_invoices_createKey_key" ON "warehouse_supplier_invoices"("createKey");
CREATE INDEX "warehouse_supplier_invoices_warehouseId_status_capturedAt_idx" ON "warehouse_supplier_invoices"("warehouseId", "status", "capturedAt" DESC);
-- One live invoice number per vendor (a rejected one may be captured again).
CREATE UNIQUE INDEX "warehouse_supplier_invoices_vendor_invoice_key" ON "warehouse_supplier_invoices"("vendorId", lower("invoiceNo")) WHERE "status" <> 'REJECTED';
