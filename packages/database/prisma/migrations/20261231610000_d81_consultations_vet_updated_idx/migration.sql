-- D-81 P2: realtime `sync` / GET /vet/doctor/sync: a vet's consults changed since a time.
-- Single statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY "consultations_vetId_updatedAt_idx" ON "consultations" ("vetId", "updatedAt");
