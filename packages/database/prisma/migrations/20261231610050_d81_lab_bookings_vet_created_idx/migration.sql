-- D-81 vet app lab list (a vet's bookings, newest first).
CREATE INDEX CONCURRENTLY "vet_lab_bookings_vetId_createdAt_idx" ON "vet_lab_bookings" ("vetId", "createdAt");
