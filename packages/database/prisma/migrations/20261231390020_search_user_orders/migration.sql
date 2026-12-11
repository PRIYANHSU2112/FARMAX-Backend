-- D-76 #10: customers' orders for search-to-fill (new, empty table: plain index is fine).
CREATE TABLE "search_user_orders" (
  "orderId" UUID NOT NULL,
  "userId" UUID,
  "placedAt" TIMESTAMP(3),
  "paid" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "search_user_orders_pkey" PRIMARY KEY ("orderId")
);
CREATE INDEX "search_user_orders_userId_placedAt_idx" ON "search_user_orders"("userId", "placedAt");
