-- D-81 P2: realtime `sync` / GET /vet/sync: a farmer's consults changed since a time.
-- Single statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
CREATE INDEX CONCURRENTLY "consultations_farmerUserId_updatedAt_idx" ON "consultations" ("farmerUserId", "updatedAt");
