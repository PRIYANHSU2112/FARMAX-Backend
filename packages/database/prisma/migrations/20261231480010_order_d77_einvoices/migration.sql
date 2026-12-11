-- D-77 P6 (W20.02): e-invoice (IRN) workflow row per B2B tax document.

CREATE TYPE "EInvoiceStatus" AS ENUM ('DRAFT', 'PENDING', 'GENERATED', 'FAILED', 'CANCELLED');

CREATE TABLE "order_einvoices" (
    "taxDocumentId" UUID NOT NULL,
    "docNo" VARCHAR(16) NOT NULL,
    "docType" "TaxDocumentType" NOT NULL,
    "orderId" UUID NOT NULL,
    "buyerGstin" CHAR(15) NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL,
    "status" "EInvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(500),
    "submittedBy" UUID,
    "generatedAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(300),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_einvoices_pkey" PRIMARY KEY ("taxDocumentId")
);

CREATE INDEX "order_einvoices_status_issuedAt_taxDocumentId_idx" ON "order_einvoices"("status", "issuedAt" DESC, "taxDocumentId");
CREATE INDEX "order_einvoices_issuedAt_taxDocumentId_idx" ON "order_einvoices"("issuedAt" DESC, "taxDocumentId");

-- B2B documents already issued (buyer GSTIN present).
INSERT INTO "order_einvoices"
  ("taxDocumentId", "docNo", "docType", "orderId", "buyerGstin", "totalPaise", "issuedAt", "status",
   "generatedAt", "updatedAt")
SELECT "id", "docNo", "docType", "orderId", "buyerGstin", "grandTotalPaise", "issuedAt",
       CASE WHEN "irn" IS NULL THEN 'DRAFT'::"EInvoiceStatus" ELSE 'GENERATED'::"EInvoiceStatus" END,
       "ackDate", now()
FROM "tax_documents"
WHERE "buyerGstin" IS NOT NULL AND "docType" IN ('TAX_INVOICE', 'CREDIT_NOTE');
