-- D-79 P7 vendor portal stock views (own positions only).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_stock_positions_vendorId_warehouseId_idx" ON "warehouse_stock_positions"("vendorId", "warehouseId");
