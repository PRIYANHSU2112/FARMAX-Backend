-- D-84: ad_invoices_adjustmentId_key on an existing table (one statement, no lock).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "ad_invoices_adjustmentId_key" ON "ad_invoices"("adjustmentId");
