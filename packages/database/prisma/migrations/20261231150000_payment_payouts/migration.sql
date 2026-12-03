-- CreateTable
CREATE TABLE "payment_fund_accounts" (
    "id" UUID NOT NULL,
    "ownerType" VARCHAR(20) NOT NULL,
    "ownerId" UUID NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "providerContactId" VARCHAR(40) NOT NULL,
    "providerFundAccountId" VARCHAR(40) NOT NULL,
    "accountType" VARCHAR(12) NOT NULL,
    "nameOnAccount" VARCHAR(120) NOT NULL,
    "ifsc" VARCHAR(11),
    "last4" VARCHAR(4),
    "vpaMasked" VARCHAR(80),
    "status" VARCHAR(12) NOT NULL,
    "providerValidationId" VARCHAR(40),
    "nameMatch" BOOLEAN,
    "failureReason" VARCHAR(40),
    "validatedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_fund_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_payouts" (
    "id" UUID NOT NULL,
    "sourceType" VARCHAR(30) NOT NULL,
    "sourceRef" VARCHAR(80) NOT NULL,
    "fundAccountId" UUID NOT NULL,
    "amountPaise" INTEGER NOT NULL,
    "mode" VARCHAR(6) NOT NULL,
    "narration" VARCHAR(30) NOT NULL,
    "provider" VARCHAR(20) NOT NULL,
    "providerPayoutId" VARCHAR(40),
    "status" VARCHAR(12) NOT NULL,
    "statusReason" VARCHAR(200),
    "utr" VARCHAR(40),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "queuedAt" TIMESTAMP(3),
    "processedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_payouts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "payment_fund_accounts_providerFundAccountId_key" ON "payment_fund_accounts"("providerFundAccountId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_fund_accounts_providerValidationId_key" ON "payment_fund_accounts"("providerValidationId");

-- CreateIndex
CREATE INDEX "payment_fund_accounts_ownerType_ownerId_idx" ON "payment_fund_accounts"("ownerType", "ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "payment_payouts_sourceRef_key" ON "payment_payouts"("sourceRef");

-- CreateIndex
CREATE UNIQUE INDEX "payment_payouts_providerPayoutId_key" ON "payment_payouts"("providerPayoutId");

-- CreateIndex
CREATE INDEX "payment_payouts_status_updatedAt_idx" ON "payment_payouts"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "payment_payouts_fundAccountId_idx" ON "payment_payouts"("fundAccountId");
