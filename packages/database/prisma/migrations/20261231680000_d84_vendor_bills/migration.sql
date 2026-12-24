-- D-84 Step 3: who pays for an offer, daily vendor bills, GST paid only on a matching invoice, checked bank changes, returned payments.
ALTER TABLE "order_lines" ADD COLUMN "memberDiscount" DECIMAL(14,2) NOT NULL DEFAULT 0;

ALTER TABLE "promotions" ADD COLUMN "fundedByVendorId" UUID;

ALTER TABLE "vendor_payables" ADD COLUMN "billId" UUID,
ADD COLUMN "gstReleasedAt" TIMESTAMP(3),
ADD COLUMN "gstRunId" UUID,
ADD COLUMN "tdsPaise" BIGINT;

ALTER TABLE "vendor_payments" ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN "last4" VARCHAR(4);

ALTER TABLE "vendor_runs" ADD COLUMN "gstHeldPaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "gstReleasedPaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "tdsPaise" BIGINT NOT NULL DEFAULT 0;

ALTER TABLE "vendor_tax_invoices" ADD COLUMN "billIds" UUID[];

ALTER TABLE "warehouse_order_lines" ADD COLUMN "memberDiscount" DECIMAL(14,2) NOT NULL DEFAULT 0,
ADD COLUMN "vendorDiscounts" JSONB NOT NULL DEFAULT '{}';

ALTER TABLE "warehouse_title_events" ADD COLUMN "farmxDiscountPaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "vendorDiscountPaise" BIGINT NOT NULL DEFAULT 0;

CREATE TABLE "vendor_bills" (
    "id" UUID NOT NULL,
    "billNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "buyerGstin" VARCHAR(15) NOT NULL,
    "billDate" DATE NOT NULL,
    "kind" VARCHAR(11) NOT NULL,
    "status" VARCHAR(8) NOT NULL DEFAULT 'OPEN',
    "units" INTEGER NOT NULL DEFAULT 0,
    "valuePaise" BIGINT NOT NULL DEFAULT 0,
    "gstPaise" BIGINT NOT NULL DEFAULT 0,
    "invoiceId" UUID,
    "settledAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_bills_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vendor_payment_returns" (
    "id" UUID NOT NULL,
    "returnNo" VARCHAR(20) NOT NULL,
    "paymentId" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "returnedAt" TIMESTAMP(3) NOT NULL,
    "reference" VARCHAR(40),
    "reason" VARCHAR(500) NOT NULL,
    "proofKey" VARCHAR(300) NOT NULL,
    "status" VARCHAR(8) NOT NULL DEFAULT 'PENDING',
    "raisedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_payment_returns_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "vendor_payee_changes" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "accountName" VARCHAR(120) NOT NULL,
    "accountCipher" BYTEA NOT NULL,
    "kid" VARCHAR(16) NOT NULL,
    "last4" VARCHAR(4) NOT NULL,
    "ifsc" VARCHAR(11) NOT NULL,
    "bankName" VARCHAR(80),
    "proofKey" VARCHAR(300) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" VARCHAR(8) NOT NULL DEFAULT 'PENDING',
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_payee_changes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vendor_bills_billNo_key" ON "vendor_bills"("billNo");

CREATE INDEX "vendor_bills_vendorId_billDate_id_idx" ON "vendor_bills"("vendorId", "billDate" DESC, "id");

CREATE INDEX "vendor_bills_status_billDate_id_idx" ON "vendor_bills"("status", "billDate" DESC, "id");

CREATE INDEX "vendor_bills_updatedAt_id_idx" ON "vendor_bills"("updatedAt", "id");

CREATE UNIQUE INDEX "vendor_bills_vendorId_buyerGstin_billDate_kind_key" ON "vendor_bills"("vendorId", "buyerGstin", "billDate", "kind");

CREATE UNIQUE INDEX "vendor_payment_returns_returnNo_key" ON "vendor_payment_returns"("returnNo");

CREATE INDEX "vendor_payment_returns_runId_idx" ON "vendor_payment_returns"("runId");

CREATE INDEX "vendor_payment_returns_vendorId_returnedAt_idx" ON "vendor_payment_returns"("vendorId", "returnedAt");

CREATE INDEX "vendor_payment_returns_status_createdAt_id_idx" ON "vendor_payment_returns"("status", "createdAt" DESC, "id");

CREATE INDEX "vendor_payee_changes_vendorId_createdAt_idx" ON "vendor_payee_changes"("vendorId", "createdAt" DESC);

CREATE INDEX "vendor_payee_changes_status_createdAt_id_idx" ON "vendor_payee_changes"("status", "createdAt" DESC, "id");

-- Offers made for a vendor's liquidation programme are paid by that vendor.
UPDATE "promotions" p SET "fundedByVendorId" = l."vendorId"
FROM "vendor_liq_programmes" l WHERE left(p."sourceRef", 40) = 'liq:' || l."id"::text;

-- One open bank change per vendor; a payment comes back once.
CREATE UNIQUE INDEX "vendor_payee_changes_one_pending" ON "vendor_payee_changes" ("vendorId") WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "vendor_payment_returns_one_live" ON "vendor_payment_returns" ("paymentId") WHERE "status" <> 'REJECTED';
