-- D-80 P6: membership delivery benefit (free / % off / fixed fee, limits, cold share, N per month).
ALTER TYPE "MembershipBenefitPeriod" ADD VALUE IF NOT EXISTS 'MONTH' AFTER 'NONE';
CREATE TYPE "MembershipDeliveryMode" AS ENUM ('FREE', 'PERCENT', 'FIXED_FEE');

ALTER TABLE "membership_benefits"
  ADD COLUMN "deliveryMode" "MembershipDeliveryMode",
  ADD COLUMN "maxWeightGrams" INTEGER,
  ADD COLUMN "maxDistanceKm" INTEGER,
  ADD COLUMN "coldPercentBp" INTEGER,
  ADD COLUMN "afterQuotaPercentBp" INTEGER;

ALTER TABLE "membership_benefits" ADD CONSTRAINT "membership_benefits_delivery_chk" CHECK (
  CASE WHEN "type" = 'FREE_FREIGHT' THEN
    ("deliveryMode" IS DISTINCT FROM 'PERCENT' OR COALESCE("percentBp", 0) BETWEEN 1 AND 9900) AND
    ("deliveryMode" IS DISTINCT FROM 'FIXED_FEE' OR COALESCE("amountPaise", 0) > 0) AND
    ("quantity" IS NULL OR ("quantity" BETWEEN 1 AND 100 AND "period" <> 'NONE')) AND
    COALESCE("maxWeightGrams", 1) > 0 AND COALESCE("maxDistanceKm", 1) > 0 AND
    COALESCE("coldPercentBp", 0) BETWEEN 0 AND 10000 AND
    (COALESCE("afterQuotaPercentBp", 0) BETWEEN 0 AND 9900) AND
    ("afterQuotaPercentBp" IS NULL OR "quantity" IS NOT NULL)
  ELSE
    "deliveryMode" IS NULL AND "maxWeightGrams" IS NULL AND "maxDistanceKm" IS NULL AND
    "coldPercentBp" IS NULL AND "afterQuotaPercentBp" IS NULL
  END
);

ALTER TABLE "membership_benefit_uses" ADD COLUMN "verifiedAt" TIMESTAMP(3);
