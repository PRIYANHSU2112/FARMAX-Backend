-- D-76 #49: payment success by rail scans gateway attempts by createdAt.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payment_attempts_createdAt_idx" ON "payment_attempts"("createdAt");
