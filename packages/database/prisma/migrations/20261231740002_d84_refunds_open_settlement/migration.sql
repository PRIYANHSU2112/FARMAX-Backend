-- D-84: gateway refunds that no settlement was reduced by yet (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "refunds_open_settlement_idx" ON "refunds"("processedAt", "id")
  WHERE "settlementId" IS NULL AND "status" = 'PROCESSED' AND "providerRefundId" LIKE 'rfnd%';
