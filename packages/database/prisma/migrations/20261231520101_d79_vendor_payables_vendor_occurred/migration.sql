-- D-79 P2: tax-invoice check and vendor statements read one vendor's sales by date.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payables_vendorId_occurredAt_idx" ON "vendor_payables"("vendorId", "occurredAt");
