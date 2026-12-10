-- D-72 wallet-service membership benefits: CUSTOM rows may repeat per tier (the partial unique of
-- 20261231210100 replaces the old one), CUSTOM carries no numbers, and quantity benefits are counted
-- in membership_benefit_uses.
DROP INDEX "membership_benefits_tierId_type_key";

ALTER TABLE "membership_benefits" DROP CONSTRAINT "membership_benefits_type_chk";
ALTER TABLE "membership_benefits" ADD CONSTRAINT "membership_benefits_type_chk" CHECK (
  ("type" <> 'PRICE_DISCOUNT_PCT' OR ("percentBp" BETWEEN 1 AND 5000)) AND
  ("type" <> 'FREE_TELE_CONSULT' OR ("quantity" BETWEEN 1 AND 100 AND "period" <> 'NONE')) AND
  ("type" <> 'LAB_CREDIT' OR ("amountPaise" > 0 AND "period" <> 'NONE')) AND
  ("type" <> 'FREE_FREIGHT' OR "minOrderPaise" IS NULL OR "minOrderPaise" > 0) AND
  ("type" <> 'CLEARANCE_EARLY_ACCESS' OR ("hoursEarly" BETWEEN 1 AND 720)) AND
  ("type" <> 'CUSTOM' OR ("percentBp" IS NULL AND "amountPaise" IS NULL AND "quantity" IS NULL
    AND "minOrderPaise" IS NULL AND "hoursEarly" IS NULL AND "period" = 'NONE'))
);

-- CreateEnum
CREATE TYPE "MembershipBenefitUseStatus" AS ENUM ('ACTIVE', 'RELEASED');

-- CreateTable
CREATE TABLE "membership_benefit_uses" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" "MembershipBenefitType" NOT NULL,
    "refId" VARCHAR(80) NOT NULL,
    "periodKey" VARCHAR(20) NOT NULL,
    "status" "MembershipBenefitUseStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "membership_benefit_uses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "membership_benefit_uses_type_refId_key" ON "membership_benefit_uses"("type", "refId");

-- CreateIndex
CREATE INDEX "membership_benefit_uses_userId_type_periodKey_status_idx" ON "membership_benefit_uses"("userId", "type", "periodKey", "status");

ALTER TABLE "membership_benefit_uses" ADD CONSTRAINT "membership_benefit_uses_released_chk" CHECK (
  ("status" = 'RELEASED') = ("releasedAt" IS NOT NULL)
);
