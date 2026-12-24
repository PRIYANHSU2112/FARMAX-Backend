-- D-84: vendor_payables_sourceId_idx on an existing table (one statement, no lock): the bill behind a purchase entry.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payables_sourceId_idx" ON "vendor_payables"("sourceId");
