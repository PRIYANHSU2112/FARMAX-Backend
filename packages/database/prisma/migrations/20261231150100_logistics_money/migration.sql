-- AlterTable
ALTER TABLE "logistics_driver_profiles" ADD COLUMN     "tdsExempt" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "logistics_trip_views" ADD COLUMN     "assetsReconciledAt" TIMESTAMP(3),
ADD COLUMN     "lostAssets" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "logistics_rate_cards" (
    "id" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "warehouseId" UUID,
    "refrigerated" BOOLEAN NOT NULL DEFAULT false,
    "driverType" VARCHAR(10),
    "basePerTripPaise" INTEGER NOT NULL,
    "perKmPaise" INTEGER NOT NULL,
    "perStopPaise" INTEGER NOT NULL,
    "perFailedStopPaise" INTEGER NOT NULL,
    "perTransferDropPaise" INTEGER NOT NULL DEFAULT 0,
    "assetLossPaise" INTEGER NOT NULL DEFAULT 0,
    "effectiveFrom" DATE NOT NULL,
    "effectiveUntil" DATE NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
    "createdBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_rate_cards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_earning_statements" (
    "id" UUID NOT NULL,
    "statementNo" VARCHAR(24) NOT NULL,
    "driverId" UUID NOT NULL,
    "warehouseId" UUID,
    "driverType" VARCHAR(10) NOT NULL,
    "date" DATE NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "shiftIds" UUID[],
    "tripIds" UUID[],
    "stops" INTEGER NOT NULL DEFAULT 0,
    "failedStops" INTEGER NOT NULL DEFAULT 0,
    "drops" INTEGER NOT NULL DEFAULT 0,
    "gpsKm" DECIMAL(8,1) NOT NULL DEFAULT 0,
    "plannedKm" DECIMAL(8,1) NOT NULL DEFAULT 0,
    "odometerKm" INTEGER,
    "paidKm" DECIMAL(8,1) NOT NULL DEFAULT 0,
    "kmReview" BOOLEAN NOT NULL DEFAULT false,
    "kmReviewReasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "lines" JSONB NOT NULL DEFAULT '[]',
    "grossPaise" INTEGER NOT NULL DEFAULT 0,
    "deductionsPaise" INTEGER NOT NULL DEFAULT 0,
    "adjustmentsPaise" INTEGER NOT NULL DEFAULT 0,
    "carryInPaise" INTEGER NOT NULL DEFAULT 0,
    "tdsBasePaise" INTEGER NOT NULL DEFAULT 0,
    "tdsPaise" INTEGER NOT NULL DEFAULT 0,
    "tdsRule" JSONB,
    "payablePaise" INTEGER NOT NULL DEFAULT 0,
    "carryForwardPaise" INTEGER NOT NULL DEFAULT 0,
    "settleAfter" TIMESTAMP(3),
    "settledAt" TIMESTAMP(3),
    "rebuildCount" INTEGER NOT NULL DEFAULT 0,
    "assetsUnconfirmed" BOOLEAN NOT NULL DEFAULT false,
    "holdReason" VARCHAR(300),
    "heldBy" UUID,
    "heldAt" TIMESTAMP(3),
    "approvedBy" UUID,
    "approvedAt" TIMESTAMP(3),
    "rejectedBy" UUID,
    "rejectedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(300),
    "payoutAttempt" INTEGER NOT NULL DEFAULT 0,
    "payoutId" UUID,
    "payoutHoldReason" VARCHAR(40),
    "payoutError" VARCHAR(200),
    "utr" VARCHAR(40),
    "paidAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_earning_statements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_statement_adjustments" (
    "id" UUID NOT NULL,
    "driverId" UUID NOT NULL,
    "statementId" UUID,
    "amountPaise" INTEGER NOT NULL,
    "kind" VARCHAR(12) NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "createdBy" UUID,
    "refId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "logistics_statement_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "logistics_bank_accounts" (
    "id" UUID NOT NULL,
    "driverId" UUID NOT NULL,
    "status" VARCHAR(20) NOT NULL,
    "isChange" BOOLEAN NOT NULL DEFAULT false,
    "fundAccountId" UUID NOT NULL,
    "accountType" VARCHAR(12) NOT NULL,
    "accountName" VARCHAR(120) NOT NULL,
    "bankName" VARCHAR(80),
    "branch" VARCHAR(80),
    "ifsc" VARCHAR(11),
    "last4" VARCHAR(4),
    "vpaMasked" VARCHAR(80),
    "failureReason" VARCHAR(40),
    "verifiedAt" TIMESTAMP(3),
    "coolingUntil" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(300),
    "passbookKey" VARCHAR(300),
    "passbookDeleteBy" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_bank_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "logistics_rate_cards_status_effectiveFrom_idx" ON "logistics_rate_cards"("status", "effectiveFrom");

-- CreateIndex
CREATE UNIQUE INDEX "logistics_earning_statements_statementNo_key" ON "logistics_earning_statements"("statementNo");

-- CreateIndex
CREATE INDEX "logistics_earning_statements_status_date_idx" ON "logistics_earning_statements"("status", "date");

-- CreateIndex
CREATE INDEX "logistics_earning_statements_warehouseId_date_idx" ON "logistics_earning_statements"("warehouseId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "logistics_earning_statements_driverId_date_key" ON "logistics_earning_statements"("driverId", "date");

-- CreateIndex
CREATE INDEX "logistics_statement_adjustments_statementId_idx" ON "logistics_statement_adjustments"("statementId");

-- CreateIndex
CREATE INDEX "logistics_statement_adjustments_driverId_statementId_idx" ON "logistics_statement_adjustments"("driverId", "statementId");

-- CreateIndex
CREATE UNIQUE INDEX "logistics_bank_accounts_fundAccountId_key" ON "logistics_bank_accounts"("fundAccountId");

-- CreateIndex
CREATE INDEX "logistics_bank_accounts_driverId_createdAt_idx" ON "logistics_bank_accounts"("driverId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "logistics_bank_accounts_status_createdAt_idx" ON "logistics_bank_accounts"("status", "createdAt");

-- Rate cards: ACTIVE cards of one scope (warehouse or global, refrigerated, driver type or all)
-- never overlap in time (btree_gist is installed by the vet booking migration).
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "logistics_rate_cards" ADD CONSTRAINT "logistics_rate_cards_no_overlap" EXCLUDE USING gist (
  (COALESCE("warehouseId", '00000000-0000-0000-0000-000000000000'::uuid)) WITH =,
  "refrigerated" WITH =,
  (COALESCE("driverType", '*')) WITH =,
  daterange("effectiveFrom", "effectiveUntil", '[)') WITH &&
) WHERE ("status" = 'ACTIVE');
ALTER TABLE "logistics_rate_cards" ADD CONSTRAINT "logistics_rate_cards_range_check"
  CHECK ("effectiveUntil" > "effectiveFrom");

-- Bank accounts: one ACTIVE and one change in flight per driver.
CREATE UNIQUE INDEX "logistics_bank_accounts_active_key" ON "logistics_bank_accounts"("driverId")
  WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "logistics_bank_accounts_inflight_key" ON "logistics_bank_accounts"("driverId")
  WHERE "status" IN ('VALIDATING', 'AWAITING_APPROVAL');
