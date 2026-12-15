-- D-79 P10 vendor insights: replenishment suggestions, report exports + schedules; sales read models (order geo, demand weeks / months).
-- CreateTable
CREATE TABLE "vendor_replenishments" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "node" VARCHAR(120) NOT NULL,
    "variantId" UUID NOT NULL,
    "item" VARCHAR(200) NOT NULL,
    "suggestedQty" INTEGER NOT NULL,
    "forecastQty" INTEGER NOT NULL,
    "stockQty" INTEGER NOT NULL,
    "reason" VARCHAR(300) NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "runDay" DATE NOT NULL,
    "quotationId" UUID,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_replenishments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_report_exports" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "reportKey" VARCHAR(40) NOT NULL,
    "format" VARCHAR(4) NOT NULL,
    "params" JSONB NOT NULL,
    "status" VARCHAR(8) NOT NULL DEFAULT 'QUEUED',
    "requestedBy" UUID,
    "scheduleId" UUID,
    "fileName" VARCHAR(120),
    "mime" VARCHAR(100),
    "body" BYTEA,
    "rowCount" INTEGER,
    "error" VARCHAR(300),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_report_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_report_schedules" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "reportKey" VARCHAR(40) NOT NULL,
    "frequency" VARCHAR(8) NOT NULL,
    "format" VARCHAR(4) NOT NULL,
    "recipients" TEXT[],
    "bounced" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "nextRunAt" TIMESTAMP(3) NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "createdBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_report_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_order_geo" (
    "orderId" UUID NOT NULL,
    "farmId" UUID,
    "district" VARCHAR(80),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_order_geo_pkey" PRIMARY KEY ("orderId")
);

-- CreateTable
CREATE TABLE "vendor_demand_weeks" (
    "vendorId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "nodeId" UUID NOT NULL,
    "weekStart" DATE NOT NULL,
    "qty" INTEGER NOT NULL,

    CONSTRAINT "vendor_demand_weeks_pkey" PRIMARY KEY ("vendorId","variantId","nodeId","weekStart")
);

-- CreateTable
CREATE TABLE "vendor_demand_months" (
    "vendorId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "district" VARCHAR(80) NOT NULL,
    "month" DATE NOT NULL,
    "qty" INTEGER NOT NULL,
    "farms" INTEGER NOT NULL,

    CONSTRAINT "vendor_demand_months_pkey" PRIMARY KEY ("vendorId","variantId","district","month")
);

-- CreateIndex
CREATE INDEX "vendor_replenishments_vendorId_status_createdAt_id_idx" ON "vendor_replenishments"("vendorId", "status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "vendor_replenishments_status_runDay_idx" ON "vendor_replenishments"("status", "runDay");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_replenishments_vendorId_warehouseId_variantId_runDay_key" ON "vendor_replenishments"("vendorId", "warehouseId", "variantId", "runDay");

-- CreateIndex
CREATE INDEX "vendor_report_exports_vendorId_reportKey_createdAt_idx" ON "vendor_report_exports"("vendorId", "reportKey", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "vendor_report_exports_status_createdAt_idx" ON "vendor_report_exports"("status", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_report_exports_expiresAt_idx" ON "vendor_report_exports"("expiresAt");

-- CreateIndex
CREATE INDEX "vendor_report_schedules_vendorId_createdAt_idx" ON "vendor_report_schedules"("vendorId", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_report_schedules_nextRunAt_idx" ON "vendor_report_schedules"("nextRunAt");

-- CreateIndex
CREATE INDEX "vendor_demand_months_vendorId_month_idx" ON "vendor_demand_months"("vendorId", "month");

