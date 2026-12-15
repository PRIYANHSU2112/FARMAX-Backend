-- D-78 C27: reason category and evidence of a stock adjustment (additive).
ALTER TABLE "warehouse_stock_adjustments"
  ADD COLUMN "reasonCategory" VARCHAR(40),
  ADD COLUMN "mediaIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
