-- D-84: one title event may be split in a due and a not-due part.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payables_titleEventId_part_key" ON "vendor_payables"("titleEventId", "part");
