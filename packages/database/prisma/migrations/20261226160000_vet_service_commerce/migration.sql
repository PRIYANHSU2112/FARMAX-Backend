-- D-63 vet-service phase 6: dispensing (Rx purchase saga), auto-repeat plans + cycles, withdrawal
-- courses + dose logs, nudge dismissals. Local / test databases only (not Neon).

-- CreateEnum
CREATE TYPE "DispenseStatus" AS ENUM ('RESERVED', 'COMMITTED', 'RELEASED', 'REVERSED');

-- CreateEnum
CREATE TYPE "DispenseExceptionType" AS ENUM ('OVER_CAP_LATE_COMMIT', 'RX_TERMINAL', 'OVER_REVERSAL');

-- CreateEnum
CREATE TYPE "RepeatPlanStatus" AS ENUM ('ACTIVE', 'PAUSED', 'CANCELLING', 'ENDED', 'CANCELLED', 'REVIEW_REQUIRED');

-- CreateEnum
CREATE TYPE "RepeatCycleStatus" AS ENUM ('SCHEDULED', 'ORDER_CREATED', 'PAID', 'DELIVERED', 'SKIPPED', 'CANCELLED');

-- AlterTable
ALTER TABLE "vet_prescriptions" ADD COLUMN     "reminderStage" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "vet_rx_dispenses" (
    "id" UUID NOT NULL,
    "checkoutRef" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "rxItemId" UUID NOT NULL,
    "cycleNo" INTEGER,
    "variantId" UUID NOT NULL,
    "packs" INTEGER NOT NULL,
    "packSize" DECIMAL(12,3) NOT NULL,
    "qty" DECIMAL(14,3) NOT NULL,
    "reversedQty" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "capAtCheckout" DECIMAL(14,3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" "DispenseStatus" NOT NULL DEFAULT 'RESERVED',
    "prevStatus" "DispenseStatus",
    "statusReason" VARCHAR(120),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_rx_dispenses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_dispense_reversals" (
    "id" UUID NOT NULL,
    "returnId" VARCHAR(120) NOT NULL,
    "dispenseId" UUID NOT NULL,
    "qty" DECIMAL(14,3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_rx_dispense_reversals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_dispense_exceptions" (
    "id" UUID NOT NULL,
    "type" "DispenseExceptionType" NOT NULL,
    "rxId" UUID NOT NULL,
    "rxItemId" UUID,
    "dispenseId" UUID,
    "checkoutRef" UUID,
    "qty" DECIMAL(14,3),
    "note" VARCHAR(500) NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" UUID,
    "resolution" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_rx_dispense_exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_substitutions" (
    "id" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "rxItemId" UUID NOT NULL,
    "fromVariantId" UUID NOT NULL,
    "toVariantId" UUID NOT NULL,
    "reason" VARCHAR(200) NOT NULL,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_rx_substitutions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_repeat_plans" (
    "id" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "farmerUserId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "everyDays" INTEGER NOT NULL,
    "totalCycles" INTEGER NOT NULL,
    "startsOn" DATE NOT NULL,
    "endsOn" DATE NOT NULL,
    "addressId" UUID,
    "status" "RepeatPlanStatus" NOT NULL DEFAULT 'ACTIVE',
    "prevStatus" "RepeatPlanStatus",
    "statusReason" VARCHAR(300),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_repeat_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_repeat_cycles" (
    "id" UUID NOT NULL,
    "planId" UUID NOT NULL,
    "cycleNo" INTEGER NOT NULL,
    "dueOn" DATE NOT NULL,
    "cutoffAt" TIMESTAMP(3) NOT NULL,
    "addressId" UUID,
    "checkoutRef" UUID,
    "orderId" UUID,
    "orderNo" VARCHAR(24),
    "amount" DECIMAL(14,2),
    "status" "RepeatCycleStatus" NOT NULL DEFAULT 'SCHEDULED',
    "prevStatus" "RepeatCycleStatus",
    "promptedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_repeat_cycles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_withdrawal_courses" (
    "id" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "rxItemId" UUID NOT NULL,
    "rxNo" VARCHAR(16) NOT NULL,
    "farmId" UUID NOT NULL,
    "shedId" UUID NOT NULL,
    "flockId" UUID NOT NULL,
    "shedName" VARCHAR(60) NOT NULL,
    "birdType" VARCHAR(20) NOT NULL,
    "birdCount" INTEGER NOT NULL,
    "productName" VARCHAR(200) NOT NULL,
    "plannedStart" DATE NOT NULL,
    "startedOn" DATE,
    "durationDays" INTEGER NOT NULL,
    "eggDays" INTEGER NOT NULL,
    "meatDays" INTEGER NOT NULL,
    "clearanceLoggedAt" TIMESTAMP(3),
    "clearanceLoggedBy" UUID,
    "clearanceNote" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_withdrawal_courses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_dose_logs" (
    "id" UUID NOT NULL,
    "courseId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "loggedBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_dose_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_nudge_dismissals" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "nudgeKey" VARCHAR(120) NOT NULL,
    "until" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_nudge_dismissals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vet_rx_dispenses_rxItemId_status_idx" ON "vet_rx_dispenses"("rxItemId", "status");

-- CreateIndex
CREATE INDEX "vet_rx_dispenses_status_expiresAt_idx" ON "vet_rx_dispenses"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "vet_rx_dispenses_rxId_idx" ON "vet_rx_dispenses"("rxId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_rx_dispenses_checkoutRef_rxItemId_key" ON "vet_rx_dispenses"("checkoutRef", "rxItemId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_rx_dispense_reversals_returnId_dispenseId_key" ON "vet_rx_dispense_reversals"("returnId", "dispenseId");

-- CreateIndex
CREATE INDEX "vet_rx_dispense_exceptions_resolvedAt_createdAt_idx" ON "vet_rx_dispense_exceptions"("resolvedAt", "createdAt");

-- CreateIndex
CREATE INDEX "vet_rx_substitutions_rxId_idx" ON "vet_rx_substitutions"("rxId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_repeat_plans_rxId_key" ON "vet_repeat_plans"("rxId");

-- CreateIndex
CREATE INDEX "vet_repeat_plans_farmId_status_idx" ON "vet_repeat_plans"("farmId", "status");

-- CreateIndex
CREATE INDEX "vet_repeat_cycles_status_dueOn_idx" ON "vet_repeat_cycles"("status", "dueOn");

-- CreateIndex
CREATE INDEX "vet_repeat_cycles_checkoutRef_idx" ON "vet_repeat_cycles"("checkoutRef");

-- CreateIndex
CREATE UNIQUE INDEX "vet_repeat_cycles_planId_cycleNo_key" ON "vet_repeat_cycles"("planId", "cycleNo");

-- CreateIndex
CREATE INDEX "vet_withdrawal_courses_farmId_createdAt_idx" ON "vet_withdrawal_courses"("farmId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "vet_withdrawal_courses_rxItemId_flockId_key" ON "vet_withdrawal_courses"("rxItemId", "flockId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_dose_logs_courseId_date_key" ON "vet_dose_logs"("courseId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "vet_nudge_dismissals_userId_nudgeKey_key" ON "vet_nudge_dismissals"("userId", "nudgeKey");


-- ── D-63 phase 6 raw SQL ──
-- Dispense rows: base quantities; REVERSED means fully reversed (#36); reversedQty within qty (#49).
ALTER TABLE "vet_rx_dispenses" ADD CONSTRAINT "vet_rx_dispenses_chk" CHECK (
  "packs" >= 1 AND "packSize" > 0 AND "qty" > 0 AND "capAtCheckout" >= 0
  AND "reversedQty" >= 0 AND "reversedQty" <= "qty"
  AND ("status" <> 'REVERSED' OR "reversedQty" = "qty")
  AND ("cycleNo" IS NULL OR "cycleNo" >= 1)
);
ALTER TABLE "vet_rx_dispense_reversals" ADD CONSTRAINT "vet_rx_dispense_reversals_chk" CHECK ("qty" > 0);
CREATE TRIGGER "vet_rx_dispense_reversals_append_only"
  BEFORE UPDATE OR DELETE ON "vet_rx_dispense_reversals"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();
CREATE TRIGGER "vet_rx_substitutions_append_only"
  BEFORE UPDATE OR DELETE ON "vet_rx_substitutions"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();
CREATE TRIGGER "vet_dose_logs_append_only"
  BEFORE UPDATE OR DELETE ON "vet_dose_logs"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();

ALTER TABLE "vet_repeat_plans" ADD CONSTRAINT "vet_repeat_plans_chk"
  CHECK ("everyDays" BETWEEN 1 AND 90 AND "totalCycles" BETWEEN 2 AND 12 AND "endsOn" >= "startsOn");
ALTER TABLE "vet_repeat_cycles" ADD CONSTRAINT "vet_repeat_cycles_chk"
  CHECK ("cycleNo" >= 1 AND ("status" NOT IN ('ORDER_CREATED', 'PAID', 'DELIVERED') OR "orderId" IS NOT NULL));
ALTER TABLE "vet_withdrawal_courses" ADD CONSTRAINT "vet_withdrawal_courses_chk"
  CHECK ("durationDays" >= 1 AND "eggDays" >= 0 AND "meatDays" >= 0 AND "birdCount" >= 0);

-- State machines (vet_guard_transition from the phase 1 migration).
CREATE TRIGGER "vet_rx_dispenses_transition"
  BEFORE UPDATE ON "vet_rx_dispenses"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('rx_dispense');
CREATE TRIGGER "vet_repeat_plans_transition"
  BEFORE UPDATE ON "vet_repeat_plans"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('repeat_plan');
CREATE TRIGGER "vet_repeat_cycles_transition"
  BEFORE UPDATE ON "vet_repeat_cycles"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('repeat_cycle');

SET vet.allow_transition_edit = 'on';
INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES
  ('rx_dispense', 'RESERVED', 'COMMITTED', NULL),
  ('rx_dispense', 'RESERVED', 'RELEASED', NULL),
  ('rx_dispense', 'RELEASED', 'COMMITTED', 'LATE_COMMIT'),
  ('rx_dispense', 'COMMITTED', 'REVERSED', NULL),
  ('repeat_plan', 'ACTIVE', 'PAUSED', NULL),
  ('repeat_plan', 'PAUSED', 'ACTIVE', NULL),
  ('repeat_plan', 'ACTIVE', 'CANCELLING', NULL),
  ('repeat_plan', 'PAUSED', 'CANCELLING', NULL),
  ('repeat_plan', 'REVIEW_REQUIRED', 'CANCELLING', NULL),
  ('repeat_plan', 'CANCELLING', 'CANCELLED', NULL),
  ('repeat_plan', 'ACTIVE', 'REVIEW_REQUIRED', NULL),
  ('repeat_plan', 'REVIEW_REQUIRED', 'ENDED', NULL),
  ('repeat_plan', 'ACTIVE', 'ENDED', NULL),
  ('repeat_cycle', 'SCHEDULED', 'ORDER_CREATED', NULL),
  ('repeat_cycle', 'SCHEDULED', 'SKIPPED', NULL),
  ('repeat_cycle', 'SCHEDULED', 'CANCELLED', NULL),
  ('repeat_cycle', 'ORDER_CREATED', 'PAID', NULL),
  ('repeat_cycle', 'ORDER_CREATED', 'SKIPPED', NULL),
  ('repeat_cycle', 'ORDER_CREATED', 'CANCELLED', NULL),
  ('repeat_cycle', 'PAID', 'DELIVERED', NULL);
RESET vet.allow_transition_edit;
