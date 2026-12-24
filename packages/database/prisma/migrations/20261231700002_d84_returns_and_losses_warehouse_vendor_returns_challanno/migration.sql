-- D-84: warehouse_vendor_returns_challanNo_key on an existing table (one statement, no lock).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_vendor_returns_challanNo_key" ON "warehouse_vendor_returns"("challanNo");
