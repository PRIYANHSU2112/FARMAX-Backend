-- D-63 phase 6 follow-up: the order line of an OVER_CAP_LATE_COMMIT / RX_TERMINAL exception is
-- refunded automatically through order-service (#29 / #33 / #48); MANUAL = needs a person.
CREATE TYPE "RxLineRefundStatus" AS ENUM ('PENDING', 'REQUESTED', 'MANUAL');

ALTER TABLE "vet_rx_dispense_exceptions"
  ADD COLUMN "refundStatus" "RxLineRefundStatus",
  ADD COLUMN "refundAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "refundNextAt" TIMESTAMP(3),
  ADD COLUMN "refundError" VARCHAR(300);

CREATE INDEX "vet_rx_dispense_exceptions_refundStatus_refundNextAt_idx"
  ON "vet_rx_dispense_exceptions"("refundStatus", "refundNextAt");

ALTER TABLE "vet_rx_dispense_exceptions" ADD CONSTRAINT "vet_rx_dispense_exceptions_refund_chk"
  CHECK ("refundAttempts" >= 0 AND ("refundStatus" IS NULL OR "dispenseId" IS NOT NULL));
