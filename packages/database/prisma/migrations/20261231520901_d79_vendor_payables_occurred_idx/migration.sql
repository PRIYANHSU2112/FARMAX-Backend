-- D-79 P10: nightly demand rollups read sales by date.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payables_occurredAt_idx" ON "vendor_payables"("occurredAt");
