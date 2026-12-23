-- D-84 step 2: dispatch drafts, the accounting registers and the vendor quote behind both.
ALTER TABLE "vendor_payables" ADD COLUMN "sourceId" UUID;

ALTER TABLE "warehouse_lot_allocations" ADD COLUMN "titleTrigger" VARCHAR(12);

ALTER TABLE "warehouse_shipments" ADD COLUMN "draftInvoiceNo" VARCHAR(30),
ADD COLUMN "invoiceVoidMonth" VARCHAR(7);

CREATE TABLE "acc_documents" (
    "id" UUID NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "refId" VARCHAR(80) NOT NULL,
    "docNo" VARCHAR(40) NOT NULL,
    "docDate" DATE NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "partyId" UUID,
    "partyName" VARCHAR(160),
    "partyGstin" VARCHAR(15),
    "gstin" VARCHAR(15),
    "placeOfSupply" VARCHAR(2),
    "section" VARCHAR(8),
    "originalRef" VARCHAR(80),
    "orderId" UUID,
    "orderNo" VARCHAR(24),
    "shipmentId" UUID,
    "warehouseId" UUID,
    "taxablePaise" BIGINT NOT NULL DEFAULT 0,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "roundOffPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL DEFAULT 0,
    "lines" JSONB NOT NULL DEFAULT '[]',
    "meta" JSONB NOT NULL DEFAULT '{}',
    "postKey" VARCHAR(120),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_documents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "acc_dispatch_drafts" (
    "shipmentId" UUID NOT NULL,
    "shipmentNo" VARCHAR(40) NOT NULL,
    "orderId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "invoiceNo" VARCHAR(16) NOT NULL,
    "status" VARCHAR(8) NOT NULL,
    "error" VARCHAR(500),
    "purchases" JSONB NOT NULL DEFAULT '[]',
    "dispatchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_dispatch_drafts_pkey" PRIMARY KEY ("shipmentId")
);

CREATE TABLE "acc_sync_cursors" (
    "source" VARCHAR(40) NOT NULL,
    "cursor" VARCHAR(80),
    "lastRunAt" TIMESTAMP(3),
    "lastOkAt" TIMESTAMP(3),
    "lastError" VARCHAR(500),

    CONSTRAINT "acc_sync_cursors_pkey" PRIMARY KEY ("source")
);

CREATE TABLE "acc_issues" (
    "id" UUID NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "refKey" VARCHAR(120) NOT NULL,
    "source" VARCHAR(40),
    "subject" VARCHAR(160) NOT NULL,
    "detail" VARCHAR(500) NOT NULL,
    "payload" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "status" VARCHAR(8) NOT NULL DEFAULT 'OPEN',
    "resolvedBy" UUID,
    "resolvedAt" TIMESTAMP(3),
    "note" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_issues_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vendor_quotes" (
    "allocationId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "unitPricePaise" BIGINT,
    "termId" UUID NOT NULL,
    "basis" VARCHAR(12) NOT NULL,
    "unitPaise" BIGINT,
    "grossPaise" BIGINT NOT NULL,
    "commissionPaise" BIGINT NOT NULL,
    "gstPaise" BIGINT NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "gstBps" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_quotes_pkey" PRIMARY KEY ("allocationId")
);

CREATE INDEX "acc_documents_type_docDate_id_idx" ON "acc_documents"("type", "docDate" DESC, "id" DESC);

CREATE INDEX "acc_documents_partyId_docDate_idx" ON "acc_documents"("partyId", "docDate" DESC);

CREATE INDEX "acc_documents_shipmentId_idx" ON "acc_documents"("shipmentId");

CREATE INDEX "acc_documents_orderId_idx" ON "acc_documents"("orderId");

CREATE INDEX "acc_documents_originalRef_idx" ON "acc_documents"("originalRef");

CREATE INDEX "acc_documents_docNo_idx" ON "acc_documents"("docNo");

CREATE INDEX "acc_documents_postKey_idx" ON "acc_documents"("postKey");

CREATE UNIQUE INDEX "acc_documents_type_refId_key" ON "acc_documents"("type", "refId");

CREATE INDEX "acc_dispatch_drafts_status_updatedAt_idx" ON "acc_dispatch_drafts"("status", "updatedAt");

CREATE INDEX "acc_dispatch_drafts_warehouseId_status_idx" ON "acc_dispatch_drafts"("warehouseId", "status");

CREATE INDEX "acc_issues_status_id_idx" ON "acc_issues"("status", "id" DESC);

CREATE INDEX "acc_issues_status_kind_id_idx" ON "acc_issues"("status", "kind", "id" DESC);

CREATE UNIQUE INDEX "acc_issues_kind_refKey_key" ON "acc_issues"("kind", "refKey");

ALTER TABLE "acc_dispatch_drafts" ADD CONSTRAINT "acc_dispatch_drafts_chk" CHECK (
  "status" IN ('READY', 'ERROR', 'DROPPED', 'POSTED') AND (("status" = 'ERROR') = ("error" IS NOT NULL)));
ALTER TABLE "acc_issues" ADD CONSTRAINT "acc_issues_chk" CHECK ("status" IN ('OPEN', 'DONE'));
ALTER TABLE "vendor_quotes" ADD CONSTRAINT "vendor_quotes_chk" CHECK (
  "qty" > 0 AND "amountPaise" = "grossPaise" - "commissionPaise" + "gstPaise");
