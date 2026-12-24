-- D-84: vet_lab_bookings_updatedAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vet_lab_bookings_updatedAt_id_idx" ON "vet_lab_bookings"("updatedAt", "id");
