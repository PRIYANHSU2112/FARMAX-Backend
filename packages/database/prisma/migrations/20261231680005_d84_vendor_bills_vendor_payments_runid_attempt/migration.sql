-- D-84: vendor_payments_runId_attempt_key on an existing table (one statement, no lock).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payments_runId_attempt_key" ON "vendor_payments"("runId", "attempt");
