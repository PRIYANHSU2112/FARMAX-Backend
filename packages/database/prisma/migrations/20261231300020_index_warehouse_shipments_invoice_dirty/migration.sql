CREATE INDEX CONCURRENTLY "warehouse_shipments_invoiceDirtyAt_idx" ON "warehouse_shipments"("invoiceDirtyAt") WHERE "invoiceDirtyAt" IS NOT NULL;
