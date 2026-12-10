CREATE INDEX CONCURRENTLY "orders_placedAt_gmv_idx" ON "orders"("placedAt", "status", "paidAt", "paymentMethod", "channel", "userId", "farmId", "itemSubtotal", "cancelledGross", "priceVerified");
