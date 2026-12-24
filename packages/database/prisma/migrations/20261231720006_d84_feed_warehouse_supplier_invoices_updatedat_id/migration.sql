-- D-84: warehouse_supplier_invoices_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_supplier_invoices_updatedAt_id_idx" ON "warehouse_supplier_invoices"("updatedAt", "id");
