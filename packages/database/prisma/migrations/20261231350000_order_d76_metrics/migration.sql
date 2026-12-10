-- D-76 metrics: GMV = itemSubtotal − cancelledGross (published price ex-GST, cancelled lines out);
-- K1 = orders whose every line was charged its published LIST / TIER / MEMBER price.
ALTER TABLE "orders" ADD COLUMN "cancelledGross" DECIMAL(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN "priceVerified" BOOLEAN;

UPDATE "orders" o SET "cancelledGross" = c."gross"
FROM (
  SELECT "orderId", SUM("cancelledQty" * "unitPrice") AS "gross"
  FROM "order_lines" WHERE "cancelledQty" > 0 GROUP BY "orderId"
) c
WHERE c."orderId" = o."id";

-- Same check as OrdersRepository.create (keep the two in step).
UPDATE "orders" o SET "priceVerified" = NOT EXISTS (
  SELECT 1 FROM "order_lines" l
  WHERE l."orderId" = o."id"
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(o."priceTrace"->'lines') = 'array' THEN o."priceTrace"->'lines' ELSE '[]'::jsonb END
      ) t
      WHERE t->>'variantId' = l."variantId"::text
        AND t->>'priceSource' IN ('LIST', 'TIER', 'MEMBER')
        AND (t->>'unitPrice')::numeric = l."unitPrice" * 100
    )
);
