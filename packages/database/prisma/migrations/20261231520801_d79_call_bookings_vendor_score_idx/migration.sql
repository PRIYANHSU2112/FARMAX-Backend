-- D-79 P9: vendor lead queue (score, then slot).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "call_bookings_vendorId_leadScore_startAt_id_idx" ON "call_bookings"("vendorId", "leadScore" DESC, "startAt", "id");
