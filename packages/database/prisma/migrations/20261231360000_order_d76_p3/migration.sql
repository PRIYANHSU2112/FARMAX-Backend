-- D-76 Phase 3: line facts for K4 / cross-category, the order's primary node, farm rollups,
-- ticket links (K9), blocked-Rx log (#64) and the pharma-category setting.

ALTER TABLE "order_lines"
  ADD COLUMN "categoryPath" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "rxRequired" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "orders" ADD COLUMN "nodeId" UUID;

CREATE TABLE "order_farm_months" (
  "farmId" UUID NOT NULL,
  "month" DATE NOT NULL,
  "orders" INTEGER NOT NULL,
  "gmv" DECIMAL(14,2) NOT NULL,
  CONSTRAINT "order_farm_months_pkey" PRIMARY KEY ("farmId", "month")
);
CREATE INDEX "order_farm_months_month_gmv_idx" ON "order_farm_months"("month", "gmv");

CREATE TABLE "order_farm_firsts" (
  "farmId" UUID NOT NULL,
  "firstAt" TIMESTAMP(3) NOT NULL,
  "secondAt" TIMESTAMP(3),
  "crossCategory" BOOLEAN NOT NULL DEFAULT false,
  "nodeId" UUID,
  "district" VARCHAR(60),
  CONSTRAINT "order_farm_firsts_pkey" PRIMARY KEY ("farmId")
);
CREATE INDEX "order_farm_firsts_firstAt_idx" ON "order_farm_firsts"("firstAt");

CREATE TABLE "order_support_links" (
  "orderId" UUID NOT NULL,
  "ticketId" UUID NOT NULL,
  "ticketAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "order_support_links_pkey" PRIMARY KEY ("orderId")
);

CREATE TABLE "cart_rx_blocks" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "variantId" UUID NOT NULL,
  "day" DATE NOT NULL,
  "blockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "routedAt" TIMESTAMP(3),
  "consultationId" UUID,
  CONSTRAINT "cart_rx_blocks_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "cart_rx_blocks_userId_variantId_day_key" ON "cart_rx_blocks"("userId", "variantId", "day");
CREATE INDEX "cart_rx_blocks_blockedAt_idx" ON "cart_rx_blocks"("blockedAt");

-- Backfill line facts from the variant read model (today's facts; history had none).
UPDATE "order_lines" l
SET "categoryPath" = v."categoryPath", "rxRequired" = v."isPrescriptionRequired"
FROM "order_variant_projections" v
WHERE v."variantId" = l."variantId";

-- One-off backfills from the owners' tables (same database; skipped where they do not exist).
DO $$
BEGIN
  IF to_regclass('inventory_reservation_lines') IS NOT NULL THEN
    UPDATE "orders" o SET "nodeId" = p."warehouseId"
    FROM (
      SELECT DISTINCT ON (r."orderRef") r."orderRef", l."warehouseId"
      FROM "inventory_reservations" r
      JOIN "inventory_reservation_lines" l ON l."reservationId" = r."id"
      GROUP BY r."orderRef", l."warehouseId"
      ORDER BY r."orderRef", COUNT(*) DESC, SUM(l."qty") DESC, l."warehouseId"
    ) p
    WHERE p."orderRef" = o."id"::text;
  END IF;
  IF to_regclass('support_tickets') IS NOT NULL THEN
    INSERT INTO "order_support_links" ("orderId", "ticketId", "ticketAt")
    SELECT DISTINCT ON (t."orderId") t."orderId", t."id", t."createdAt"
    FROM "support_tickets" t
    WHERE t."orderId" IS NOT NULL
    ORDER BY t."orderId", t."createdAt", t."id"
    ON CONFLICT ("orderId") DO NOTHING;
  END IF;
END $$;

-- K4: categories (and everything under them) that count as pharma, besides Rx-required items.
INSERT INTO "order_settings" ("key", "value") VALUES ('pharmaCategoryIds', '[]')
ON CONFLICT ("key") DO NOTHING;
