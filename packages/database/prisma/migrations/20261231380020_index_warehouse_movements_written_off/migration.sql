-- D-76 P5 (K5, #57): write-off movements by time. Partial, so SQL only (see WmsStockMovement).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_stock_movements_written_off_idx" ON "warehouse_stock_movements"("createdAt") WHERE "toStatus" = 'WRITTEN_OFF';
