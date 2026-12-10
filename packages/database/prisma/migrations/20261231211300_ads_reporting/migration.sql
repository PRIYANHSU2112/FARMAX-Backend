-- D-73 Phase 5: report schedules, platform day counters, territory on clicks / orders / leads.
CREATE TYPE "AdReportCadence" AS ENUM ('WEEKLY', 'MONTHLY');
CREATE TYPE "AdReportFormat" AS ENUM ('XLSX', 'PDF');

CREATE TABLE "ad_report_schedules" (
    "id" UUID NOT NULL,
    "advertiserId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "cadence" "AdReportCadence" NOT NULL,
    "format" "AdReportFormat" NOT NULL,
    "filters" JSONB NOT NULL DEFAULT '{}',
    "nextRunAt" TIMESTAMP(3) NOT NULL,
    "lastRunAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ad_report_schedules_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ad_report_schedules_advertiserId_createdAt_id_idx" ON "ad_report_schedules"("advertiserId", "createdAt", "id");
CREATE INDEX "ad_report_schedules_due_idx" ON "ad_report_schedules"("nextRunAt") WHERE "active";

CREATE TABLE "ad_daily_counters" (
    "day" DATE NOT NULL,
    "gmvPaise" BIGINT NOT NULL DEFAULT 0,
    "adTickets" INTEGER NOT NULL DEFAULT 0,
    "audienceChecks" INTEGER NOT NULL DEFAULT 0,
    "audienceBlocked" INTEGER NOT NULL DEFAULT 0,
    "farms" INTEGER,
    "optedOutFarms" INTEGER,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ad_daily_counters_pkey" PRIMARY KEY ("day")
);

-- Nullable columns, no default: metadata-only on existing tables.
ALTER TABLE "ad_tracking_events" ADD COLUMN "mandalKey" VARCHAR(90), ADD COLUMN "productionType" VARCHAR(30);
ALTER TABLE "ad_attributions" ADD COLUMN "mandalKey" VARCHAR(90), ADD COLUMN "productionType" VARCHAR(30);
ALTER TABLE "ad_leads" ADD COLUMN "mandalKey" VARCHAR(90), ADD COLUMN "productionType" VARCHAR(30);
