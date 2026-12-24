-- D-84: the bills that are not paid yet (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "acc_documents_open_bills" ON "acc_documents" ("partyId", "docDate") WHERE "duePaise" <> "paidPaise";
