-- D-79 P9: a vendor's reps.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "experts_vendorId_idx" ON "experts"("vendorId");
