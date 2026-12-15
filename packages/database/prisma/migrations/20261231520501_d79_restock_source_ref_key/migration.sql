-- D-79 P6: one PO per accepted vendor quotation (idempotent create by sourceRef).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_restock_requests_sourceRef_key" ON "warehouse_restock_requests"("sourceRef");
