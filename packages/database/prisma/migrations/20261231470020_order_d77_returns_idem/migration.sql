-- D-77 W17: create retries with the same Idempotency-Key return the same row.
ALTER TABLE "order_returns" ADD COLUMN "idemKey" VARCHAR(110);
ALTER TABLE "order_credit_note_requests" ADD COLUMN "idemKey" VARCHAR(110);
CREATE UNIQUE INDEX "order_returns_idemKey_key" ON "order_returns"("idemKey");
CREATE UNIQUE INDEX "order_credit_note_requests_idemKey_key" ON "order_credit_note_requests"("idemKey");
