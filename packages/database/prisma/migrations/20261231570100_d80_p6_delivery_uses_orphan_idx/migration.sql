-- Orphan job: delivery uses whose order was not seen yet (a handful of rows at any time).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "membership_benefit_uses_unverified_idx" ON "membership_benefit_uses" ("updatedAt") WHERE "type" = 'FREE_FREIGHT' AND "status" = 'ACTIVE' AND "verifiedAt" IS NULL;
