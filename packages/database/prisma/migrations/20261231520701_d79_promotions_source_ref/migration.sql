-- D-79 P8: order-service promotions owned by another service (vendor liquidation).
ALTER TABLE "promotions" ADD COLUMN IF NOT EXISTS "sourceRef" VARCHAR(60);
