-- D-84: money the gateway holds and has not settled yet (one statement, no lock).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "payments_open_settlement_idx" ON "payments"("capturedAt", "id")
  WHERE "settlementId" IS NULL AND "capturedPaise" > 0 AND "provider" <> 'WALLET';
