CREATE INDEX CONCURRENTLY IF NOT EXISTS "ad_bookings_settle_due_idx" ON "ad_bookings"("endDate") WHERE "status" = 'COMPLETED' AND "resultsFinalAt" IS NULL;
