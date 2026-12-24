-- D-84: every payment of a driver statement, and money the bank sent back.
CREATE TABLE "logistics_statement_payments" (
    "id" UUID NOT NULL,
    "statementId" UUID NOT NULL,
    "driverId" UUID NOT NULL,
    "warehouseId" UUID,
    "attempt" INTEGER NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "utr" VARCHAR(40),
    "method" VARCHAR(16) NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "paidBy" UUID,
    "payoutId" UUID,
    "bankAccountId" UUID,
    "note" VARCHAR(300),
    "returnStatus" VARCHAR(10),
    "returnedOn" DATE,
    "returnReference" VARCHAR(40),
    "returnReason" VARCHAR(300),
    "returnProofKey" VARCHAR(300),
    "returnBy" UUID,
    "returnAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "logistics_statement_payments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "logistics_statement_payments_returnStatus_returnAt_idx" ON "logistics_statement_payments"("returnStatus", "returnAt" DESC);

CREATE UNIQUE INDEX "logistics_statement_payments_statementId_attempt_key" ON "logistics_statement_payments"("statementId", "attempt");

-- What was paid before this table existed, as the first payment of each statement.
INSERT INTO "logistics_statement_payments"
  ("id", "statementId", "driverId", "warehouseId", "attempt", "amountPaise", "utr", "method", "paidAt",
   "paidBy", "payoutId", "bankAccountId", "note", "createdAt")
SELECT gen_random_uuid(), s."id", s."driverId", s."warehouseId", 1, s."payablePaise", s."utr",
  COALESCE(s."payoutMethod", 'RAZORPAYX'), COALESCE(s."paidAt", s."updatedAt"),
  s."releasedBy", s."payoutId", s."payeeBankAccountId", s."payoutNote", COALESCE(s."paidAt", s."updatedAt")
FROM "logistics_earning_statements" s
WHERE s."status" = 'PAID' AND s."payablePaise" > 0;

ALTER TABLE "logistics_statement_payments" ADD CONSTRAINT "logistics_statement_payments_return_chk" CHECK (
  "amountPaise" > 0
  AND COALESCE("returnStatus" IN ('REQUESTED', 'RETURNED', 'REJECTED'), true)
  AND ("returnStatus" IS NULL OR "returnedOn" IS NOT NULL)
  -- Nobody decides on their own report.
  AND ("decidedBy" IS NULL OR "returnBy" IS DISTINCT FROM "decidedBy"));
