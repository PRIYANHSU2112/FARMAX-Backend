-- D-84: ad_payments_capturedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ad_payments_capturedAt_id_idx" ON "ad_payments"("capturedAt", "id");
