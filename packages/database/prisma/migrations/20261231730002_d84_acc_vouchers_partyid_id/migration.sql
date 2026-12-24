-- D-84: acc_vouchers_partyId_id_idx on an existing table (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "acc_vouchers_partyId_id_idx" ON "acc_vouchers"("partyId", "id" DESC);
