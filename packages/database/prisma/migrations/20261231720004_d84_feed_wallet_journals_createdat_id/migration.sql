-- D-84: wallet_journals_createdAt_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "wallet_journals_createdAt_id_idx" ON "wallet_journals"("createdAt", "id");
