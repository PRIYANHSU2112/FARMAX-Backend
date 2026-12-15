-- D-79 P9 (call-service): vendor leads, reps, assisted orders, disputes, digest. Written, not applied (user applies at the end).

-- CreateEnum
CREATE TYPE "CallAssistedOrderStatus" AS ENUM ('DRAFT', 'OTP_SENT', 'CONFIRMED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CallLeadDisputeStatus" AS ENUM ('OPEN', 'UNDER_REVIEW', 'ACCEPTED', 'REJECTED');

-- AlterTable
ALTER TABLE "call_bookings" ADD COLUMN     "disputeAcceptedAt" TIMESTAMP(3),
ADD COLUMN     "leadScoreParts" JSONB,
ADD COLUMN     "variantId" UUID,
ADD COLUMN     "vendorId" UUID;

-- AlterTable
ALTER TABLE "call_attempts" ADD COLUMN     "startedByUserId" UUID,
ALTER COLUMN "result" DROP NOT NULL;

-- AlterTable
ALTER TABLE "experts" ADD COLUMN     "backupExpertId" UUID,
ADD COLUMN     "onDuty" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "pinCodes" VARCHAR(6)[] DEFAULT ARRAY[]::VARCHAR(6)[],
ADD COLUMN     "vendorId" UUID;

-- CreateTable
CREATE TABLE "call_assisted_orders" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "expertId" UUID NOT NULL,
    "createdByUserId" UUID NOT NULL,
    "customerUserId" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "productName" VARCHAR(200) NOT NULL,
    "pack" VARCHAR(80),
    "quantity" INTEGER NOT NULL,
    "unitPrice" DECIMAL(14,2) NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,
    "rxRequired" BOOLEAN NOT NULL,
    "addressId" UUID NOT NULL,
    "status" "CallAssistedOrderStatus" NOT NULL,
    "otpSends" SMALLINT NOT NULL DEFAULT 0,
    "otpSentAt" TIMESTAMP(3),
    "confirmedAt" TIMESTAMP(3),
    "orderId" UUID,
    "orderNo" VARCHAR(40),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_assisted_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_lead_disputes" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "leadNo" VARCHAR(20) NOT NULL,
    "reasonCode" VARCHAR(40) NOT NULL,
    "note" VARCHAR(500),
    "status" "CallLeadDisputeStatus" NOT NULL,
    "raisedByUserId" UUID NOT NULL,
    "reviewerUserId" UUID,
    "decidedByUserId" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_lead_disputes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "call_lead_digests" (
    "userId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "call_lead_digests_pkey" PRIMARY KEY ("userId","vendorId")
);

-- CreateIndex
CREATE INDEX "call_assisted_orders_bookingId_createdAt_idx" ON "call_assisted_orders"("bookingId", "createdAt");

-- CreateIndex
CREATE INDEX "call_assisted_orders_vendorId_createdAt_id_idx" ON "call_assisted_orders"("vendorId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "call_assisted_orders_expertId_createdAt_id_idx" ON "call_assisted_orders"("expertId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "call_lead_disputes_vendorId_createdAt_id_idx" ON "call_lead_disputes"("vendorId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "call_lead_disputes_status_createdAt_idx" ON "call_lead_disputes"("status", "createdAt");

-- CreateIndex
CREATE INDEX "call_lead_digests_vendorId_enabled_idx" ON "call_lead_digests"("vendorId", "enabled");

-- ───────────────────────── Constraints Prisma cannot express ─────────────────────────
-- One open assisted order per lead (a rebuild updates it); one open dispute per lead.
CREATE UNIQUE INDEX "call_assisted_orders_one_open_per_booking" ON "call_assisted_orders" ("bookingId") WHERE "status" IN ('DRAFT', 'OTP_SENT');
CREATE UNIQUE INDEX "call_lead_disputes_one_open_per_booking" ON "call_lead_disputes" ("bookingId") WHERE "status" IN ('OPEN', 'UNDER_REVIEW');
ALTER TABLE "call_assisted_orders" ADD CONSTRAINT "call_assisted_orders_qty_chk" CHECK ("quantity" BETWEEN 1 AND 99999 AND "unitPrice" >= 0 AND "total" >= 0);
ALTER TABLE "experts" ADD CONSTRAINT "experts_backup_not_self_chk" CHECK ("backupExpertId" IS NULL OR "backupExpertId" <> "id");

-- ───────────────────────── Seed: the seven lead dispositions (CRD §18) ─────────────────────────
UPDATE "call_options" SET "isActive" = false, "updatedAt" = CURRENT_TIMESTAMP
WHERE "type" = 'DISPOSITION' AND "code" IN ('INTERESTED', 'ORDER_PLACED', 'FOLLOW_UP', 'NOT_INTERESTED');
INSERT INTO "call_options" ("id", "type", "code", "label", "icon", "sortOrder", "meta", "updatedAt")
SELECT gen_random_uuid(), 'DISPOSITION'::"CallOptionType", v."code", v."label", NULL, v."sortOrder", NULL, CURRENT_TIMESTAMP
FROM (VALUES
  ('CONVERTED', 'Converted (order placed)', 11),
  ('FOLLOW_UP_BOOKED', 'Follow-up booked', 12),
  ('NEEDS_SAMPLE', 'Needs a sample', 13),
  ('NEEDS_VET', 'Needs a vet', 14),
  ('PRICE_OBJECTION', 'Price objection', 15),
  ('NOT_REACHABLE', 'Not reachable', 16),
  ('NOT_A_FIT', 'Not a fit', 17)
) AS v("code", "label", "sortOrder")
ON CONFLICT ("type", "code") DO NOTHING;

-- ───────────────────────── Seed: lead dispute reasons (vendor-service master #20) ─────────────────────────
INSERT INTO "vendor_reason_codes" ("type", "code", "label", "active", "sortOrder") VALUES
  ('LEAD_DISPUTE', 'NOT_A_FARMER', 'Not a farmer', true, 10),
  ('LEAD_DISPUTE', 'DUPLICATE', 'Duplicate of another lead', true, 20),
  ('LEAD_DISPUTE', 'WRONG_NUMBER', 'Wrong or unreachable number', true, 30),
  ('LEAD_DISPUTE', 'OUT_OF_AREA', 'Outside our territory', true, 40),
  ('LEAD_DISPUTE', 'NOT_OUR_PRODUCT', 'Not about our product', true, 50)
ON CONFLICT ("type", "code") DO NOTHING;
