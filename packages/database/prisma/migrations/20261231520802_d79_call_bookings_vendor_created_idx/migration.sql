-- D-79 P9: vendor funnel / export by booking day.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "call_bookings_vendorId_createdAt_idx" ON "call_bookings"("vendorId", "createdAt");
