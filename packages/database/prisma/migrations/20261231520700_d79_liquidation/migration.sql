-- D-79 P8 vendor liquidation: ladders + changes, programmes, day-180 decisions (new tables).
-- CreateTable
CREATE TABLE "vendor_liq_ladders" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "tiers" JSONB NOT NULL,
    "changeId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_liq_ladders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_liq_ladder_changes" (
    "id" UUID NOT NULL,
    "changeNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "tiers" JSONB NOT NULL,
    "before" JSONB,
    "deep" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(10) NOT NULL DEFAULT 'PENDING',
    "note" VARCHAR(500),
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "reason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_liq_ladder_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_liq_programmes" (
    "id" UUID NOT NULL,
    "programmeNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "tool" VARCHAR(16) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "state" VARCHAR(16) NOT NULL DEFAULT 'PENDING_APPROVAL',
    "startOn" DATE NOT NULL,
    "endOn" DATE NOT NULL,
    "discountPct" DECIMAL(5,2),
    "lines" JSONB NOT NULL,
    "territories" TEXT[],
    "config" JSONB NOT NULL DEFAULT '{}',
    "simulation" JSONB,
    "approverRole" VARCHAR(16) NOT NULL,
    "note" VARCHAR(500),
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" VARCHAR(500),
    "promotionId" UUID,
    "pausedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_liq_programmes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_day180_decisions" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "lotKey" VARCHAR(80) NOT NULL,
    "batchId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "units" INTEGER NOT NULL,
    "choice" VARCHAR(8) NOT NULL,
    "extendDays" INTEGER,
    "note" VARCHAR(500),
    "status" VARCHAR(10) NOT NULL DEFAULT 'SUBMITTED',
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "reason" VARCHAR(500),
    "documentNo" VARCHAR(30),
    "executedBy" UUID,
    "executedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_day180_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vendor_liq_ladders_vendorId_categoryId_key" ON "vendor_liq_ladders"("vendorId", "categoryId");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_liq_ladder_changes_changeNo_key" ON "vendor_liq_ladder_changes"("changeNo");

-- CreateIndex
CREATE INDEX "vendor_liq_ladder_changes_status_createdAt_idx" ON "vendor_liq_ladder_changes"("status", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_liq_ladder_changes_vendorId_categoryId_status_idx" ON "vendor_liq_ladder_changes"("vendorId", "categoryId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_liq_programmes_programmeNo_key" ON "vendor_liq_programmes"("programmeNo");

-- CreateIndex
CREATE INDEX "vendor_liq_programmes_vendorId_createdAt_id_idx" ON "vendor_liq_programmes"("vendorId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "vendor_liq_programmes_state_createdAt_idx" ON "vendor_liq_programmes"("state", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_day180_decisions_status_createdAt_idx" ON "vendor_day180_decisions"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_day180_decisions_vendorId_lotKey_key" ON "vendor_day180_decisions"("vendorId", "lotKey");

