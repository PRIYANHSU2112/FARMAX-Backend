-- D-76 #2: ad / sales-call attributed order lines (GMV by channel).
CREATE TABLE "order_ad_lines" (
    "orderId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "quantity" INTEGER NOT NULL,
    "reversed" BOOLEAN NOT NULL DEFAULT false,
    "at" TIMESTAMP(3) NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "channel" VARCHAR(20) NOT NULL,
    "gmv" DECIMAL(14,2) NOT NULL,

    CONSTRAINT "order_ad_lines_pkey" PRIMARY KEY ("orderId","variantId")
);

-- A new empty table: a plain index (no CONCURRENTLY needed).
CREATE INDEX "order_ad_lines_placedAt_idx" ON "order_ad_lines"("placedAt");
