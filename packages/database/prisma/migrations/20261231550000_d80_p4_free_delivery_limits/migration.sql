-- D-80 phase 4: free-delivery limits (weight, distance, cold) and a monthly budget.
ALTER TABLE "promotions"
  ADD COLUMN "shipMaxWeightGrams" INTEGER,
  ADD COLUMN "shipMaxDistanceKm" INTEGER,
  ADD COLUMN "shipIncludeCold" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "monthlyDeliveryBudget" DECIMAL(14,2);

-- Offers that already exist waive cold freight today: they keep doing so.
UPDATE "promotions" SET "shipIncludeCold" = true WHERE "kind" = 'SHIPPING' OR "freeShipping";

ALTER TABLE "promotions"
  ADD CONSTRAINT "promotions_ship_limits_check" CHECK (
    ("shipMaxWeightGrams" IS NULL OR "shipMaxWeightGrams" > 0)
    AND ("shipMaxDistanceKm" IS NULL OR "shipMaxDistanceKm" > 0)
    AND ("monthlyDeliveryBudget" IS NULL OR ("monthlyDeliveryBudget" > 0 AND "kind" = 'SHIPPING'))
  );

ALTER TABLE "promo_redemptions" ADD COLUMN "budgetMonth" VARCHAR(7);

CREATE TABLE "promotion_budget_spend" (
  "promotionId" UUID NOT NULL,
  "month" VARCHAR(7) NOT NULL,
  "spent" DECIMAL(14,2) NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "promotion_budget_spend_pkey" PRIMARY KEY ("promotionId", "month"),
  CONSTRAINT "promotion_budget_spend_spent_check" CHECK ("spent" >= 0)
);
