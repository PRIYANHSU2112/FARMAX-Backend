-- D-76 P6 (#16, #22): approval time and catalogue onboarding targets.
ALTER TABLE "products" ADD COLUMN "approvedAt" TIMESTAMP(3);

-- Backfill: the latest approve in the audit log (reinstate never sets approvedAt).
UPDATE "products" p
SET "approvedAt" = a."at"
FROM (
  SELECT "targetId", max("createdAt") AS "at"
  FROM "product_audit_log"
  WHERE "action" = 'product.approve' AND "targetType" = 'product'
  GROUP BY "targetId"
) a
WHERE a."targetId" = p."id"::text;

CREATE TABLE "product_settings" (
  "id" SMALLINT NOT NULL DEFAULT 1,
  "skuTarget" INTEGER,
  "brandTarget" INTEGER,
  "version" INTEGER NOT NULL DEFAULT 0,
  "updatedByUserId" UUID,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "product_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "product_settings_one_row" CHECK ("id" = 1)
);
INSERT INTO "product_settings" ("id") VALUES (1) ON CONFLICT DO NOTHING;
