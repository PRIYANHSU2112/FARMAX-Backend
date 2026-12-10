CREATE INDEX CONCURRENTLY "warehouse_stock_movements_binId_createdAt_idx" ON "warehouse_stock_movements"("binId", "createdAt" DESC);
