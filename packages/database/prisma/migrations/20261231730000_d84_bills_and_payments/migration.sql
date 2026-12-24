-- D-84: bills, payments made by hand, and invoices for other sales.
ALTER TABLE "acc_documents" ADD COLUMN "duePaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "paidPaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "dueOn" DATE;

-- Never paid twice, never more than owed (a debit note is owed the other way round).
ALTER TABLE "acc_documents" ADD CONSTRAINT "acc_documents_paid_chk" CHECK (
  "paidPaise" = 0 OR ("paidPaise" > 0 AND "paidPaise" <= "duePaise") OR ("paidPaise" < 0 AND "paidPaise" >= "duePaise"));

ALTER TABLE "acc_vouchers" ALTER COLUMN "kind" SET DATA TYPE VARCHAR(16),
ADD COLUMN "partyId" UUID,
ADD COLUMN "reference" VARCHAR(40),
ADD COLUMN "doc" JSONB,
ADD COLUMN "files" JSONB NOT NULL DEFAULT '[]';

ALTER TABLE "acc_vouchers" DROP CONSTRAINT "acc_vouchers_chk";
ALTER TABLE "acc_vouchers" ADD CONSTRAINT "acc_vouchers_chk" CHECK (
  "kind" IN ('MANUAL', 'OPENING', 'EXPENSE_BILL', 'PROVIDER_BILL', 'INVOICE', 'CREDIT_NOTE', 'RECEIPT')
  AND "status" IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED')
  AND "totalPaise" > 0
  AND ("kind" IN ('MANUAL', 'OPENING') OR ("partyId" IS NOT NULL AND "doc" IS NOT NULL))
  -- Never self-approved, Super Admin included (recorded exception to D-82).
  AND ("status" <> 'APPROVED' OR ("decidedBy" IS NOT NULL AND "decidedBy" <> "makerId")));

-- A decided voucher keeps what was approved. An invoice gets its number and day when it is approved.
CREATE OR REPLACE FUNCTION "acc_voucher_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'vouchers are kept: % refused', TG_OP USING ERRCODE = '42501';
  END IF;
  IF (NEW."voucherNo", NEW."kind", NEW."entryDate", NEW."narration", NEW."lines", NEW."totalPaise", NEW."makerId", NEW."reversesId", NEW."partyId", NEW."files")
     IS DISTINCT FROM
     (OLD."voucherNo", OLD."kind", OLD."entryDate", OLD."narration", OLD."lines", OLD."totalPaise", OLD."makerId", OLD."reversesId", OLD."partyId", OLD."files")
     OR ((NEW."doc", NEW."reference") IS DISTINCT FROM (OLD."doc", OLD."reference") AND NOT (
       OLD."kind" IN ('INVOICE', 'CREDIT_NOTE') AND OLD."status" = 'PENDING_APPROVAL' AND NEW."status" = 'APPROVED'))
  THEN
    RAISE EXCEPTION 'a voucher cannot be edited: cancel it and make a new one' USING ERRCODE = '42501';
  END IF;
  -- Approved opening balances may be withdrawn while the books are in test mode; nothing else moves.
  IF OLD."status" <> 'PENDING_APPROVAL' AND NEW."status" <> OLD."status" AND NOT (
    OLD."status" = 'APPROVED' AND NEW."status" = 'CANCELLED' AND OLD."kind" = 'OPENING'
    AND (SELECT "ledgerMode" FROM "acc_settings" WHERE "id" = 1) = 'TEST') THEN
    RAISE EXCEPTION 'voucher % is already %', OLD."voucherNo", OLD."status" USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

CREATE TABLE "acc_payments" (
    "id" UUID NOT NULL,
    "paymentNo" VARCHAR(24) NOT NULL,
    "partyId" UUID NOT NULL,
    "bills" JSONB NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING_APPROVAL',
    "note" VARCHAR(500),
    "makerId" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "accountId" UUID,
    "paidOn" DATE,
    "utr" VARCHAR(40),
    "proof" JSONB,
    "paidBy" UUID,
    "returnedOn" DATE,
    "returnReason" VARCHAR(300),
    "returnProof" JSONB,
    "returnReportedBy" UUID,
    "returnDecidedBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_payments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "acc_payments_paymentNo_key" ON "acc_payments"("paymentNo");

CREATE UNIQUE INDEX "acc_payments_utr_key" ON "acc_payments"("utr");

CREATE INDEX "acc_payments_status_id_idx" ON "acc_payments"("status", "id" DESC);

CREATE INDEX "acc_payments_partyId_id_idx" ON "acc_payments"("partyId", "id" DESC);

-- Each step by somebody else, Super Admin included.
ALTER TABLE "acc_payments" ADD CONSTRAINT "acc_payments_chk" CHECK (
  "amountPaise" > 0
  AND "status" IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED', 'PAID', 'RETURN_REPORTED', 'RETURNED')
  AND ("status" IN ('PENDING_APPROVAL', 'REJECTED', 'CANCELLED') OR ("decidedBy" IS NOT NULL AND "decidedBy" <> "makerId"))
  AND ("status" NOT IN ('PAID', 'RETURN_REPORTED', 'RETURNED') OR (
    "paidOn" IS NOT NULL AND "utr" IS NOT NULL AND "accountId" IS NOT NULL AND "paidBy" IS NOT NULL AND "paidBy" <> "decidedBy"))
  AND ("status" NOT IN ('RETURN_REPORTED', 'RETURNED') OR ("returnedOn" IS NOT NULL AND "returnReportedBy" IS NOT NULL))
  AND ("status" <> 'RETURNED' OR ("returnDecidedBy" IS NOT NULL AND "returnDecidedBy" <> "returnReportedBy")));

-- An advertiser need not be a vendor: its ad wallet is then kept under its own name.
UPDATE "acc_accounts" SET "partyType" = NULL, "updatedAt" = now() WHERE "systemKey" = 'AD_WALLET';
