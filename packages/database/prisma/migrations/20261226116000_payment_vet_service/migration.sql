-- D-63: VET_SERVICE payments (referenceType + referenceId = vet consultation / lab booking) and
-- vet-service refunds (no order: referenceType + referenceId instead).

-- AlterTable
ALTER TABLE "payments" ADD COLUMN "referenceType" "PaymentReferenceType";

-- AlterTable
ALTER TABLE "refunds" ALTER COLUMN "orderId" DROP NOT NULL,
ADD COLUMN "referenceId" UUID,
ADD COLUMN "referenceType" "PaymentReferenceType";

-- CreateIndex
CREATE INDEX "refunds_referenceId_idx" ON "refunds"("referenceId");

-- A payment is for exactly one thing: an order, a wallet top-up, or a vet fee (with its type).
ALTER TABLE "payments" DROP CONSTRAINT "payments_purpose_chk";
ALTER TABLE "payments" ADD CONSTRAINT "payments_purpose_chk" CHECK (
  ("purpose" = 'ORDER' AND "orderId" IS NOT NULL AND "orderNo" IS NOT NULL
    AND "referenceId" IS NULL AND "referenceType" IS NULL)
  OR ("purpose" = 'WALLET_TOPUP' AND "referenceId" IS NOT NULL AND "referenceType" IS NULL
    AND "orderId" IS NULL AND "orderNo" IS NULL)
  OR ("purpose" = 'VET_SERVICE' AND "referenceId" IS NOT NULL AND "referenceType" IS NOT NULL
    AND "orderId" IS NULL AND "orderNo" IS NULL)
);

-- A refund belongs to an order, or (vet-service) to a reference — never both, never neither.
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_target_chk" CHECK (
  ("orderId" IS NOT NULL AND "referenceId" IS NULL AND "referenceType" IS NULL)
  OR ("orderId" IS NULL AND "referenceId" IS NOT NULL AND "referenceType" IS NOT NULL)
);
