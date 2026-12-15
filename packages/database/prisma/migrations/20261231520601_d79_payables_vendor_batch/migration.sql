-- D-79 P7 consignment view: settled units per vendor batch.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payables_vendorId_batchId_idx" ON "vendor_payables"("vendorId", "batchId");
