CREATE INDEX CONCURRENTLY IF NOT EXISTS "ad_bookings_status_slaDueAt_id_idx" ON "ad_bookings"("status", "slaDueAt", "id");
