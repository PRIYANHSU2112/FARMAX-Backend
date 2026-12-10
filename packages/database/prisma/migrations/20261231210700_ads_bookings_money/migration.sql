-- D-73 ads-service, Phase 2: seats, campaigns + bookings, ad wallet + payments + source refunds,
-- money requests (adjustments), tax invoices + credit notes. Plus the payment-service ADS purpose.

-- CreateEnum
CREATE TYPE "AdAdjustmentKind" AS ENUM ('CREDIT', 'MAKE_GOOD', 'WALLET_REFUND');

-- CreateEnum
CREATE TYPE "AdAdjustmentStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AdCreditTarget" AS ENUM ('WALLET', 'SOURCE');

-- CreateEnum
CREATE TYPE "AdObjective" AS ENUM ('BRAND_AWARENESS', 'PRODUCT_PROMOTION', 'CLEARANCE_PUSH', 'SALES_CALL');

-- CreateEnum
CREATE TYPE "AdBookingStatus" AS ENUM ('DRAFT', 'HELD', 'PENDING_AUTHORIZATION', 'PENDING_VALIDATION', 'PENDING_CLINICAL', 'RETURNED', 'SCHEDULED', 'LIVE', 'PAUSED', 'COMPLETED', 'CANCELLED', 'REJECTED', 'RELEASED');

-- CreateEnum
CREATE TYPE "AdDestination" AS ENUM ('PRODUCT_PAGE', 'BRAND_STORE', 'CATEGORY_PAGE', 'CLEARANCE_OFFER', 'SALES_CALL');

-- CreateEnum
CREATE TYPE "AdPaidVia" AS ENUM ('WALLET', 'RAZORPAY');

-- CreateEnum
CREATE TYPE "AdBookingDayStatus" AS ENUM ('HELD', 'SOLD');

-- CreateEnum
CREATE TYPE "AdInvoiceKind" AS ENUM ('INVOICE', 'CREDIT_NOTE');

-- CreateEnum
CREATE TYPE "AdWalletEntryKind" AS ENUM ('TOP_UP', 'BONUS', 'BOOKING', 'REFUND', 'CREDIT', 'RELEASE', 'PAYOUT', 'BONUS_FORFEITED');

-- CreateEnum
CREATE TYPE "AdWalletBucket" AS ENUM ('CASH', 'BONUS');

-- CreateEnum
CREATE TYPE "AdPaymentKind" AS ENUM ('BOOKING', 'TOPUP');

-- CreateEnum
CREATE TYPE "AdPaymentStatus" AS ENUM ('PENDING', 'CAPTURED', 'FAILED', 'RETURNED');

-- CreateEnum
CREATE TYPE "AdSourceRefundStatus" AS ENUM ('REQUESTED', 'PROCESSED', 'WALLET_CREDITED');

-- CreateTable
CREATE TABLE "ad_adjustments" (
    "id" UUID NOT NULL,
    "adjustmentNo" VARCHAR(16) NOT NULL,
    "advertiserId" UUID NOT NULL,
    "kind" "AdAdjustmentKind" NOT NULL,
    "bookingId" UUID,
    "amountPaise" BIGINT NOT NULL DEFAULT 0,
    "target" "AdCreditTarget",
    "days" DATE[],
    "reason" VARCHAR(500) NOT NULL,
    "source" VARCHAR(40),
    "status" "AdAdjustmentStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
    "requestedBy" UUID,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "utr" VARCHAR(40),
    "paidBy" UUID,
    "paidAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_campaigns" (
    "id" UUID NOT NULL,
    "advertiserId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "objective" "AdObjective" NOT NULL,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_bookings" (
    "id" UUID NOT NULL,
    "bookingNo" VARCHAR(16) NOT NULL,
    "advertiserId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "objective" "AdObjective" NOT NULL,
    "productId" UUID,
    "variantId" UUID,
    "categoryId" UUID,
    "brandId" UUID,
    "territoryCodes" TEXT[],
    "mandalKeys" TEXT[],
    "pinCodes" TEXT[],
    "ageBands" TEXT[],
    "productionTypes" TEXT[],
    "includeB2c" BOOLEAN NOT NULL DEFAULT false,
    "seatMandals" TEXT[],
    "audienceFarms" INTEGER,
    "placementCode" "AdPlacementCode",
    "days" DATE[],
    "startDate" DATE,
    "endDate" DATE,
    "creativeId" UUID,
    "destination" "AdDestination",
    "status" "AdBookingStatus" NOT NULL DEFAULT 'DRAFT',
    "statusReason" VARCHAR(500),
    "holdExpiresAt" TIMESTAMP(3),
    "rateCardId" UUID,
    "subtotalPaise" BIGINT NOT NULL DEFAULT 0,
    "launchDiscountPaise" BIGINT NOT NULL DEFAULT 0,
    "bonusUsedPaise" BIGINT NOT NULL DEFAULT 0,
    "taxablePaise" BIGINT NOT NULL DEFAULT 0,
    "cgstPaise" BIGINT NOT NULL DEFAULT 0,
    "sgstPaise" BIGINT NOT NULL DEFAULT 0,
    "igstPaise" BIGINT NOT NULL DEFAULT 0,
    "totalPaise" BIGINT NOT NULL DEFAULT 0,
    "paidVia" "AdPaidVia",
    "paidAt" TIMESTAMP(3),
    "invoiceId" UUID,
    "refundedPaise" BIGINT NOT NULL DEFAULT 0,
    "bonusRefundedPaise" BIGINT NOT NULL DEFAULT 0,
    "editVersion" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_booking_days" (
    "bookingId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "farePaise" BIGINT NOT NULL,
    "discountPaise" BIGINT NOT NULL DEFAULT 0,
    "breakdown" JSONB NOT NULL,
    "status" "AdBookingDayStatus" NOT NULL DEFAULT 'HELD',

    CONSTRAINT "ad_booking_days_pkey" PRIMARY KEY ("bookingId","day")
);

-- CreateTable
CREATE TABLE "ad_booking_events" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "action" VARCHAR(40) NOT NULL,
    "fromStatus" "AdBookingStatus",
    "toStatus" "AdBookingStatus" NOT NULL,
    "note" VARCHAR(500),
    "actorId" UUID,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_booking_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_invoices" (
    "id" UUID NOT NULL,
    "number" VARCHAR(24) NOT NULL,
    "kind" "AdInvoiceKind" NOT NULL,
    "fy" VARCHAR(7) NOT NULL,
    "advertiserId" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "invoiceId" UUID,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "buyer" JSONB NOT NULL,
    "placeOfSupply" CHAR(2) NOT NULL,
    "sellerStateCode" CHAR(2) NOT NULL,
    "sac" VARCHAR(8) NOT NULL DEFAULT '998365',
    "lines" JSONB NOT NULL,
    "subtotalPaise" BIGINT NOT NULL,
    "discountPaise" BIGINT NOT NULL,
    "taxablePaise" BIGINT NOT NULL,
    "cgstPaise" BIGINT NOT NULL,
    "sgstPaise" BIGINT NOT NULL,
    "igstPaise" BIGINT NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "creditedPaise" BIGINT NOT NULL DEFAULT 0,
    "reason" VARCHAR(40),
    "createdBy" UUID,

    CONSTRAINT "ad_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_invoice_sequences" (
    "series" VARCHAR(8) NOT NULL,
    "fy" VARCHAR(7) NOT NULL,
    "next" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "ad_invoice_sequences_pkey" PRIMARY KEY ("series","fy")
);

-- CreateTable
CREATE TABLE "ad_seats" (
    "placementCode" "AdPlacementCode" NOT NULL,
    "scopeKey" VARCHAR(36) NOT NULL,
    "mandalKey" VARCHAR(90) NOT NULL,
    "day" DATE NOT NULL,
    "capacity" SMALLINT NOT NULL,
    "held" SMALLINT NOT NULL DEFAULT 0,
    "sold" SMALLINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_seats_pkey" PRIMARY KEY ("placementCode","scopeKey","mandalKey","day")
);

-- CreateTable
CREATE TABLE "ad_wallets" (
    "advertiserId" UUID NOT NULL,
    "cashPaise" BIGINT NOT NULL DEFAULT 0,
    "bonusPaise" BIGINT NOT NULL DEFAULT 0,
    "closedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_wallets_pkey" PRIMARY KEY ("advertiserId")
);

-- CreateTable
CREATE TABLE "ad_wallet_entries" (
    "id" UUID NOT NULL,
    "advertiserId" UUID NOT NULL,
    "kind" "AdWalletEntryKind" NOT NULL,
    "bucket" "AdWalletBucket" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "cashAfterPaise" BIGINT NOT NULL,
    "bonusAfterPaise" BIGINT NOT NULL,
    "entryKey" VARCHAR(120) NOT NULL,
    "bookingId" UUID,
    "paymentId" UUID,
    "invoiceId" UUID,
    "adjustmentId" UUID,
    "reason" VARCHAR(60),
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_wallet_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_payments" (
    "id" UUID NOT NULL,
    "advertiserId" UUID NOT NULL,
    "kind" "AdPaymentKind" NOT NULL,
    "bookingId" UUID,
    "bookingVersion" INTEGER,
    "quote" JSONB,
    "amountPaise" BIGINT NOT NULL,
    "bonusReservedPaise" BIGINT NOT NULL DEFAULT 0,
    "status" "AdPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "gatewayPaymentId" UUID,
    "providerOrderId" VARCHAR(64),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "capturedAt" TIMESTAMP(3),
    "capturedPaise" BIGINT NOT NULL DEFAULT 0,
    "failureCode" VARCHAR(60),
    "userId" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_source_refunds" (
    "id" UUID NOT NULL,
    "advertiserId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "bookingId" UUID,
    "adjustmentId" UUID,
    "invoiceId" UUID,
    "amountPaise" BIGINT NOT NULL,
    "reason" VARCHAR(40) NOT NULL,
    "status" "AdSourceRefundStatus" NOT NULL DEFAULT 'REQUESTED',
    "gatewayRefundId" UUID,
    "arn" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settledAt" TIMESTAMP(3),

    CONSTRAINT "ad_source_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ad_adjustments_adjustmentNo_key" ON "ad_adjustments"("adjustmentNo");

-- CreateIndex
CREATE INDEX "ad_adjustments_status_createdAt_idx" ON "ad_adjustments"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ad_adjustments_advertiserId_status_idx" ON "ad_adjustments"("advertiserId", "status");

-- CreateIndex
CREATE INDEX "ad_adjustments_bookingId_idx" ON "ad_adjustments"("bookingId");

-- CreateIndex
CREATE INDEX "ad_campaigns_advertiserId_createdAt_id_idx" ON "ad_campaigns"("advertiserId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ad_bookings_bookingNo_key" ON "ad_bookings"("bookingNo");

-- CreateIndex
CREATE INDEX "ad_bookings_advertiserId_createdAt_id_idx" ON "ad_bookings"("advertiserId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ad_bookings_createdAt_status_idx" ON "ad_bookings"("createdAt", "status");

-- CreateIndex
CREATE INDEX "ad_bookings_campaignId_idx" ON "ad_bookings"("campaignId");

-- CreateIndex
CREATE INDEX "ad_booking_days_day_status_idx" ON "ad_booking_days"("day", "status");

-- CreateIndex
CREATE INDEX "ad_booking_events_bookingId_at_idx" ON "ad_booking_events"("bookingId", "at");

-- CreateIndex
CREATE INDEX "ad_booking_events_at_toStatus_idx" ON "ad_booking_events"("at", "toStatus");

-- CreateIndex
CREATE UNIQUE INDEX "ad_invoices_number_key" ON "ad_invoices"("number");

-- CreateIndex
CREATE INDEX "ad_invoices_issuedAt_kind_idx" ON "ad_invoices"("issuedAt", "kind");

-- CreateIndex
CREATE INDEX "ad_invoices_bookingId_idx" ON "ad_invoices"("bookingId");

-- CreateIndex
CREATE INDEX "ad_invoices_advertiserId_issuedAt_idx" ON "ad_invoices"("advertiserId", "issuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ad_wallet_entries_entryKey_key" ON "ad_wallet_entries"("entryKey");

-- CreateIndex
CREATE INDEX "ad_wallet_entries_advertiserId_createdAt_id_idx" ON "ad_wallet_entries"("advertiserId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "ad_wallet_entries_createdAt_advertiserId_idx" ON "ad_wallet_entries"("createdAt", "advertiserId");

-- CreateIndex
CREATE UNIQUE INDEX "ad_payments_gatewayPaymentId_key" ON "ad_payments"("gatewayPaymentId");

-- CreateIndex
CREATE INDEX "ad_payments_bookingId_status_idx" ON "ad_payments"("bookingId", "status");

-- CreateIndex
CREATE INDEX "ad_payments_advertiserId_status_idx" ON "ad_payments"("advertiserId", "status");

-- CreateIndex
CREATE INDEX "ad_source_refunds_advertiserId_status_idx" ON "ad_source_refunds"("advertiserId", "status");

-- CreateIndex
CREATE INDEX "ad_source_refunds_paymentId_idx" ON "ad_source_refunds"("paymentId");

-- AddForeignKey
ALTER TABLE "ad_booking_days" ADD CONSTRAINT "ad_booking_days_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "ad_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ad_booking_events" ADD CONSTRAINT "ad_booking_events_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "ad_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── Partial indexes (sweepers scan only the open rows) ──
CREATE INDEX "ad_bookings_hold_open_idx" ON "ad_bookings" ("holdExpiresAt") WHERE "status" = 'HELD';
CREATE INDEX "ad_payments_open_idx" ON "ad_payments" ("expiresAt") WHERE "status" = 'PENDING';
CREATE INDEX "ad_source_refunds_open_idx" ON "ad_source_refunds" ("createdAt") WHERE "status" = 'REQUESTED';

-- ── Numbers: AD-26-0318, ADJ-26-0041 ──
CREATE SEQUENCE "ad_booking_no_seq";
CREATE SEQUENCE "ad_adjustment_no_seq";

-- ── Integrity ──
ALTER TABLE "ad_seats" ADD CONSTRAINT "ad_seats_count_chk"
  CHECK ("held" >= 0 AND "sold" >= 0 AND "capacity" >= 0 AND "held" + "sold" <= "capacity");
ALTER TABLE "ad_bookings" ADD CONSTRAINT "ad_bookings_money_chk" CHECK (
  "subtotalPaise" >= 0 AND "launchDiscountPaise" >= 0 AND "bonusUsedPaise" >= 0
  AND "taxablePaise" >= 0 AND "cgstPaise" >= 0 AND "sgstPaise" >= 0 AND "igstPaise" >= 0
  AND "totalPaise" = "taxablePaise" + "cgstPaise" + "sgstPaise" + "igstPaise"
  AND "refundedPaise" BETWEEN 0 AND "totalPaise"
  AND "bonusRefundedPaise" BETWEEN 0 AND "bonusUsedPaise"
);
ALTER TABLE "ad_booking_days" ADD CONSTRAINT "ad_booking_days_money_chk"
  CHECK ("farePaise" > 0 AND "discountPaise" BETWEEN 0 AND "farePaise");
ALTER TABLE "ad_wallets" ADD CONSTRAINT "ad_wallets_balance_chk"
  CHECK ("cashPaise" >= 0 AND "bonusPaise" >= 0);
ALTER TABLE "ad_wallet_entries" ADD CONSTRAINT "ad_wallet_entries_ref_chk" CHECK (
  "amountPaise" <> 0 AND "cashAfterPaise" >= 0 AND "bonusAfterPaise" >= 0
  AND ("bookingId" IS NOT NULL OR "paymentId" IS NOT NULL OR "invoiceId" IS NOT NULL
    OR "adjustmentId" IS NOT NULL)
);
ALTER TABLE "ad_payments" ADD CONSTRAINT "ad_payments_kind_chk" CHECK (
  "amountPaise" > 0 AND "bonusReservedPaise" >= 0 AND "capturedPaise" >= 0
  AND (("kind" = 'BOOKING' AND "bookingId" IS NOT NULL AND "bookingVersion" IS NOT NULL)
    OR ("kind" = 'TOPUP' AND "bookingId" IS NULL AND "bonusReservedPaise" = 0))
);
ALTER TABLE "ad_source_refunds" ADD CONSTRAINT "ad_source_refunds_amount_chk"
  CHECK ("amountPaise" > 0);
-- Two people for every money request; each kind carries what it needs.
ALTER TABLE "ad_adjustments" ADD CONSTRAINT "ad_adjustments_sod_chk"
  CHECK ("decidedBy" IS NULL OR "requestedBy" IS NULL OR "decidedBy" <> "requestedBy");
ALTER TABLE "ad_adjustments" ADD CONSTRAINT "ad_adjustments_kind_chk" CHECK (
  ("kind" = 'CREDIT' AND "bookingId" IS NOT NULL AND "amountPaise" > 0 AND "target" IS NOT NULL)
  OR ("kind" = 'MAKE_GOOD' AND "bookingId" IS NOT NULL AND cardinality("days") > 0)
  OR ("kind" = 'WALLET_REFUND' AND "bookingId" IS NULL AND "amountPaise" > 0)
);
ALTER TABLE "ad_adjustments" ADD CONSTRAINT "ad_adjustments_paid_chk"
  CHECK ("status" <> 'PAID' OR ("kind" = 'WALLET_REFUND' AND "utr" IS NOT NULL AND "paidAt" IS NOT NULL));
ALTER TABLE "ad_invoices" ADD CONSTRAINT "ad_invoices_money_chk" CHECK (
  "subtotalPaise" >= 0 AND "discountPaise" >= 0 AND "taxablePaise" >= 0 AND "cgstPaise" >= 0
  AND "sgstPaise" >= 0 AND "igstPaise" >= 0
  AND "totalPaise" = "taxablePaise" + "cgstPaise" + "sgstPaise" + "igstPaise"
  AND "creditedPaise" BETWEEN 0 AND "totalPaise"
  AND (("kind" = 'INVOICE' AND "invoiceId" IS NULL)
    OR ("kind" = 'CREDIT_NOTE' AND "invoiceId" IS NOT NULL AND "creditedPaise" = 0))
);
ALTER TABLE "ad_invoice_sequences" ADD CONSTRAINT "ad_invoice_sequences_next_chk" CHECK ("next" > 0);

-- ── Append-only ledger, immutable tax documents ──
CREATE OR REPLACE FUNCTION "ad_forbid_ledger_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '"%" is append-only (% refused)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$;
CREATE TRIGGER "ad_wallet_entries_append_only" BEFORE UPDATE OR DELETE ON "ad_wallet_entries"
  FOR EACH ROW EXECUTE FUNCTION "ad_forbid_ledger_change"();
CREATE TRIGGER "ad_wallet_entries_no_truncate" BEFORE TRUNCATE ON "ad_wallet_entries"
  FOR EACH STATEMENT EXECUTE FUNCTION "ad_forbid_ledger_change"();

-- Only creditedPaise may change, and only upward; never DELETE / TRUNCATE.
CREATE OR REPLACE FUNCTION "ad_forbid_invoice_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'ad tax documents are immutable (% refused)', TG_OP USING ERRCODE = '42501';
  END IF;
  IF (to_jsonb(NEW) - 'creditedPaise') IS DISTINCT FROM (to_jsonb(OLD) - 'creditedPaise')
    OR NEW."creditedPaise" < OLD."creditedPaise" THEN
    RAISE EXCEPTION 'ad tax documents are immutable (only creditedPaise may grow)'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ad_invoices_immutable" BEFORE UPDATE OR DELETE ON "ad_invoices"
  FOR EACH ROW EXECUTE FUNCTION "ad_forbid_invoice_change"();
CREATE TRIGGER "ad_invoices_no_truncate" BEFORE TRUNCATE ON "ad_invoices"
  FOR EACH STATEMENT EXECUTE FUNCTION "ad_forbid_invoice_change"();

-- ── payment-service: ADS payments carry an ad reference (AD_BOOKING / AD_TOPUP) ──
ALTER TABLE "payments" DROP CONSTRAINT "payments_purpose_chk";
ALTER TABLE "payments" ADD CONSTRAINT "payments_purpose_chk" CHECK (
  ("purpose" = 'ORDER' AND "orderId" IS NOT NULL AND "orderNo" IS NOT NULL
    AND "referenceId" IS NULL AND "referenceType" IS NULL)
  OR ("purpose" = 'WALLET_TOPUP' AND "referenceId" IS NOT NULL AND "referenceType" IS NULL
    AND "orderId" IS NULL AND "orderNo" IS NULL)
  OR ("purpose" = 'VET_SERVICE' AND "referenceId" IS NOT NULL
    AND "referenceType" IN ('CONSULTATION', 'LAB_BOOKING') AND "orderId" IS NULL AND "orderNo" IS NULL)
  OR ("purpose" = 'ADS' AND "referenceId" IS NOT NULL
    AND "referenceType" IN ('AD_BOOKING', 'AD_TOPUP') AND "orderId" IS NULL AND "orderNo" IS NULL)
);
