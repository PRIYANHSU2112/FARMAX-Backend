-- D-84: what the payment gateway paid into the bank account (settlements and their lines), who takes care of an open item, account for TDS deducted by others.
CREATE TYPE "SettlementStatus" AS ENUM ('CREATED', 'PROCESSED', 'FAILED');

ALTER TABLE "acc_issues" ADD COLUMN "ownerId" UUID;

ALTER TABLE "payments" ADD COLUMN "settlementId" UUID;

ALTER TABLE "refunds" ADD COLUMN "settlementId" UUID;

CREATE TABLE "payment_settlements" (
    "id" UUID NOT NULL,
    "provider" "PaymentProvider" NOT NULL,
    "providerSettlementId" VARCHAR(64) NOT NULL,
    "status" "SettlementStatus" NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "utr" VARCHAR(40),
    "settledAt" TIMESTAMP(3) NOT NULL,
    "paymentsPaise" BIGINT NOT NULL DEFAULT 0,
    "paymentsCount" INTEGER NOT NULL DEFAULT 0,
    "refundsPaise" BIGINT NOT NULL DEFAULT 0,
    "refundsCount" INTEGER NOT NULL DEFAULT 0,
    "otherPaise" BIGINT NOT NULL DEFAULT 0,
    "otherCount" INTEGER NOT NULL DEFAULT 0,
    "feePaise" BIGINT NOT NULL DEFAULT 0,
    "taxPaise" BIGINT NOT NULL DEFAULT 0,
    "source" VARCHAR(4) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_settlements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payment_settlement_lines" (
    "id" UUID NOT NULL,
    "settlementId" UUID NOT NULL,
    "entityId" VARCHAR(64) NOT NULL,
    "type" VARCHAR(20) NOT NULL,
    "grossPaise" BIGINT NOT NULL,
    "feePaise" BIGINT NOT NULL,
    "taxPaise" BIGINT NOT NULL,
    "netPaise" BIGINT NOT NULL,
    "happenedAt" TIMESTAMP(3) NOT NULL,
    "method" VARCHAR(20),
    "description" VARCHAR(300),
    "disputeId" VARCHAR(64),
    "refId" UUID,
    "expectedPaise" BIGINT,

    CONSTRAINT "payment_settlement_lines_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payment_settlements_providerSettlementId_key" ON "payment_settlements"("providerSettlementId");

CREATE INDEX "payment_settlements_updatedAt_id_idx" ON "payment_settlements"("updatedAt", "id");

CREATE INDEX "payment_settlements_settledAt_id_idx" ON "payment_settlements"("settledAt", "id");

CREATE INDEX "payment_settlement_lines_entityId_idx" ON "payment_settlement_lines"("entityId");

CREATE UNIQUE INDEX "payment_settlement_lines_settlementId_entityId_key" ON "payment_settlement_lines"("settlementId", "entityId");

ALTER TABLE "payment_settlement_lines" ADD CONSTRAINT "payment_settlement_lines_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "payment_settlements"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Lines somebody must look at: a payment we do not know, a dispute, another amount than ours.
CREATE INDEX "payment_settlement_lines_unmatched_idx" ON "payment_settlement_lines"("settlementId")
  WHERE "refId" IS NULL OR "expectedPaise" <> "grossPaise";
-- What one line adds to the bank transfer is what is left after the charges.
ALTER TABLE "payment_settlement_lines" ADD CONSTRAINT "payment_settlement_lines_net_chk"
  CHECK ("netPaise" = "grossPaise" - "feePaise" - "taxPaise");
ALTER TABLE "payment_settlements" ADD CONSTRAINT "payment_settlements_chk" CHECK ("source" IN ('API', 'FILE'));

-- TDS that vendors keep back when they pay FarmX (ads, services): claimed in our own tax return.
INSERT INTO "acc_accounts" ("id", "code", "name", "type", "groupName", "systemKey", "partyType", "gstinRequired", "updatedAt")
SELECT gen_random_uuid(),
  (SELECT c::text FROM generate_series(1420, 1499) c
    WHERE NOT EXISTS (SELECT 1 FROM "acc_accounts" a WHERE a."code" = c::text) ORDER BY c LIMIT 1),
  CASE WHEN EXISTS (SELECT 1 FROM "acc_accounts" WHERE "name" = 'TDS deducted by others')
    THEN 'TDS deducted by others (system)' ELSE 'TDS deducted by others' END,
  'ASSET', 'Receivables', 'TDS_RECEIVABLE', NULL, false, now();
