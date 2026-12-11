-- D-77 P8 vendor-service settlement (tables vendor_*). Money in integer paise.

-- CreateTable
CREATE TABLE "vendor_terms" (
    "id" UUID NOT NULL,
    "termNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "scopeKey" VARCHAR(36) NOT NULL,
    "basis" VARCHAR(12) NOT NULL,
    "ratePaise" BIGINT,
    "commissionBps" INTEGER,
    "minFeePaise" BIGINT,
    "gstRateBps" INTEGER,
    "note" VARCHAR(500),
    "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
    "effectiveFrom" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "makerId" UUID NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_terms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_payables" (
    "id" UUID NOT NULL,
    "titleEventId" UUID NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "vendorId" UUID NOT NULL,
    "warehouseId" UUID,
    "variantId" UUID,
    "batchId" UUID,
    "orderId" UUID,
    "refNo" VARCHAR(40),
    "reversesTitleId" UUID,
    "qty" INTEGER NOT NULL DEFAULT 0,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING_PRICING',
    "prevStatus" VARCHAR(16),
    "holdReason" VARCHAR(500),
    "termId" UUID,
    "basis" VARCHAR(12),
    "basisSnapshot" JSONB,
    "unitPaise" BIGINT,
    "grossPaise" BIGINT NOT NULL DEFAULT 0,
    "commissionPaise" BIGINT NOT NULL DEFAULT 0,
    "gstPaise" BIGINT NOT NULL DEFAULT 0,
    "amountPaise" BIGINT NOT NULL DEFAULT 0,
    "occurredAt" TIMESTAMP(3),
    "accruedAt" TIMESTAMP(3),
    "runId" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(300),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_payables_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_deductions" (
    "id" UUID NOT NULL,
    "dedNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "kind" VARCHAR(12) NOT NULL,
    "sourceRef" VARCHAR(120) NOT NULL,
    "sourceNo" VARCHAR(40),
    "warehouseId" UUID,
    "amountPaise" BIGINT NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" VARCHAR(18) NOT NULL DEFAULT 'PENDING_APPROVAL',
    "makerId" UUID,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "runId" UUID,
    "appliedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_deductions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_runs" (
    "id" UUID NOT NULL,
    "runNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "runDate" DATE NOT NULL,
    "status" VARCHAR(18) NOT NULL DEFAULT 'DRAFT',
    "prevStatus" VARCHAR(18),
    "holdReason" VARCHAR(500),
    "payableCount" INTEGER NOT NULL DEFAULT 0,
    "deductionCount" INTEGER NOT NULL DEFAULT 0,
    "grossPaise" BIGINT NOT NULL DEFAULT 0,
    "gstPaise" BIGINT NOT NULL DEFAULT 0,
    "deductionsPaise" BIGINT NOT NULL DEFAULT 0,
    "netPaise" BIGINT NOT NULL DEFAULT 0,
    "generatedBy" UUID,
    "submittedBy" UUID,
    "submittedAt" TIMESTAMP(3),
    "approvedBy" UUID,
    "approvedAt" TIMESTAMP(3),
    "dualBy" UUID,
    "dualAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "rejectedBy" UUID,
    "rejectedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(500),
    "paidAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_payments" (
    "id" UUID NOT NULL,
    "runId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "utr" VARCHAR(30) NOT NULL,
    "paidAt" TIMESTAMP(3) NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "proofKey" VARCHAR(300),
    "payerId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_reversals" (
    "id" UUID NOT NULL,
    "revNo" VARCHAR(20) NOT NULL,
    "runId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" VARCHAR(18) NOT NULL DEFAULT 'PENDING_APPROVAL',
    "raisedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "deductionId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_reversals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_statements" (
    "id" UUID NOT NULL,
    "stmtNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "fromDay" DATE NOT NULL,
    "toDay" DATE NOT NULL,
    "totals" JSONB NOT NULL,
    "lines" JSONB NOT NULL,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_statements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_payees" (
    "vendorId" UUID NOT NULL,
    "accountName" VARCHAR(120) NOT NULL,
    "accountCipher" BYTEA NOT NULL,
    "kid" VARCHAR(16) NOT NULL,
    "last4" VARCHAR(4) NOT NULL,
    "ifsc" VARCHAR(11) NOT NULL,
    "bankName" VARCHAR(80),
    "proofKey" VARCHAR(300),
    "updatedBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_payees_pkey" PRIMARY KEY ("vendorId")
);

-- CreateTable
CREATE TABLE "vendor_audit_log" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "action" VARCHAR(60) NOT NULL,
    "targetType" VARCHAR(30) NOT NULL,
    "targetId" VARCHAR(64) NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" VARCHAR(500),
    "ip" VARCHAR(45),
    "requestId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_sequences" (
    "kind" VARCHAR(8) NOT NULL,
    "period" VARCHAR(4) NOT NULL,
    "next" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "vendor_sequences_pkey" PRIMARY KEY ("kind","period")
);

-- CreateIndex
CREATE UNIQUE INDEX "vendor_terms_termNo_key" ON "vendor_terms"("termNo");

-- CreateIndex
CREATE INDEX "vendor_terms_vendorId_scopeKey_status_idx" ON "vendor_terms"("vendorId", "scopeKey", "status");

-- CreateIndex
CREATE INDEX "vendor_terms_status_createdAt_id_idx" ON "vendor_terms"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_payables_titleEventId_key" ON "vendor_payables"("titleEventId");

-- CreateIndex
CREATE INDEX "vendor_payables_vendorId_status_accruedAt_id_idx" ON "vendor_payables"("vendorId", "status", "accruedAt", "id");

-- CreateIndex
CREATE INDEX "vendor_payables_status_createdAt_idx" ON "vendor_payables"("status", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_payables_runId_idx" ON "vendor_payables"("runId");

-- CreateIndex
CREATE INDEX "vendor_payables_createdAt_id_idx" ON "vendor_payables"("createdAt" DESC, "id");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_deductions_dedNo_key" ON "vendor_deductions"("dedNo");

-- CreateIndex
CREATE INDEX "vendor_deductions_vendorId_status_createdAt_idx" ON "vendor_deductions"("vendorId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_deductions_status_createdAt_id_idx" ON "vendor_deductions"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "vendor_deductions_runId_idx" ON "vendor_deductions"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_deductions_kind_sourceRef_key" ON "vendor_deductions"("kind", "sourceRef");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_runs_runNo_key" ON "vendor_runs"("runNo");

-- CreateIndex
CREATE INDEX "vendor_runs_status_runDate_id_idx" ON "vendor_runs"("status", "runDate" DESC, "id");

-- CreateIndex
CREATE INDEX "vendor_runs_runDate_id_idx" ON "vendor_runs"("runDate" DESC, "id");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_runs_vendorId_runDate_key" ON "vendor_runs"("vendorId", "runDate");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_payments_runId_key" ON "vendor_payments"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_payments_utr_key" ON "vendor_payments"("utr");

-- CreateIndex
CREATE INDEX "vendor_payments_vendorId_paidAt_idx" ON "vendor_payments"("vendorId", "paidAt");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_reversals_revNo_key" ON "vendor_reversals"("revNo");

-- CreateIndex
CREATE INDEX "vendor_reversals_status_createdAt_id_idx" ON "vendor_reversals"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "vendor_reversals_runId_idx" ON "vendor_reversals"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_statements_stmtNo_key" ON "vendor_statements"("stmtNo");

-- CreateIndex
CREATE INDEX "vendor_statements_vendorId_createdAt_id_idx" ON "vendor_statements"("vendorId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "vendor_statements_createdAt_id_idx" ON "vendor_statements"("createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "vendor_audit_log_targetType_targetId_createdAt_idx" ON "vendor_audit_log"("targetType", "targetId", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_audit_log_createdAt_idx" ON "vendor_audit_log"("createdAt");

-- One ACTIVE term and one open draft per vendor × scope (versions are never edited in place).
CREATE UNIQUE INDEX "vendor_terms_active_key" ON "vendor_terms" ("vendorId", "scopeKey") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "vendor_terms_open_key" ON "vendor_terms" ("vendorId", "scopeKey") WHERE "status" IN ('DRAFT', 'PENDING_APPROVAL');

-- Money rows that never change once written: audit, payments, statements.
CREATE OR REPLACE FUNCTION vendor_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER vendor_audit_log_append_only BEFORE UPDATE OR DELETE ON "vendor_audit_log"
  FOR EACH ROW EXECUTE FUNCTION vendor_append_only();
CREATE TRIGGER vendor_payments_append_only BEFORE UPDATE OR DELETE ON "vendor_payments"
  FOR EACH ROW EXECUTE FUNCTION vendor_append_only();
CREATE TRIGGER vendor_statements_append_only BEFORE UPDATE OR DELETE ON "vendor_statements"
  FOR EACH ROW EXECUTE FUNCTION vendor_append_only();
