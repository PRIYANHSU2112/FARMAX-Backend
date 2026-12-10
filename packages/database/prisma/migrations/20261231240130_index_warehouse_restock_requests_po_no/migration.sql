CREATE UNIQUE INDEX CONCURRENTLY "warehouse_restock_requests_poNo_key" ON "warehouse_restock_requests"("poNo") WHERE "poNo" IS NOT NULL;
