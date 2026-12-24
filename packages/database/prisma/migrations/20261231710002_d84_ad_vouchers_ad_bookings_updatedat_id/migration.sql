-- D-84: ad_bookings_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ad_bookings_updatedAt_id_idx" ON "ad_bookings"("updatedAt", "id");
