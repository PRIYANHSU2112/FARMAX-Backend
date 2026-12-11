-- D-76 P5 #14: SKU listing time on the order variant projection (counted from deploy on; no backfill).
ALTER TABLE "order_variant_projections" ADD COLUMN "listedAt" TIMESTAMP(3);
