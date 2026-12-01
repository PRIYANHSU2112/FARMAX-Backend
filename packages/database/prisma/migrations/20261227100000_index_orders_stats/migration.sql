CREATE INDEX CONCURRENTLY "orders_placedAt_sales_idx" ON "orders"("placedAt", "status", "paymentMethod", "userId", "farmId", "grandTotal");
