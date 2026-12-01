-- D-63 phase 7: vet-service lab tests (catalog, pickup slots, bookings, results, events).

-- CreateEnum
CREATE TYPE "LabBookingStatus" AS ENUM ('AWAITING_FARMER_CONSENT', 'PENDING_PAYMENT', 'PICKUP_SCHEDULED', 'SAMPLE_COLLECTED', 'AT_LAB', 'TESTING', 'RESULT_READY', 'COMPLETED', 'DECLINED', 'PAYMENT_FAILED', 'CANCELLED', 'SAMPLE_REJECTED');

-- CreateEnum
CREATE TYPE "LabRequestedBy" AS ENUM ('FARMER', 'VET');

-- CreateEnum
CREATE TYPE "SampleType" AS ENUM ('BLOOD_SERUM', 'LIVE_BIRDS', 'CARCASS', 'FEED', 'WATER', 'SWAB', 'DROPPINGS', 'EGGS', 'OTHER');

-- CreateEnum
CREATE TYPE "LabResultTemplate" AS ENUM ('TITRE_DISTRIBUTION', 'LIMIT_PASS_FAIL', 'AST_TABLE', 'TEXT');

-- CreateEnum
CREATE TYPE "LabResultStatus" AS ENUM ('ENTERED', 'RELEASED');

-- CreateTable
CREATE TABLE "vet_labs" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "address" VARCHAR(300) NOT NULL,
    "nodeIds" UUID[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_labs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_lab_test_categories" (
    "id" UUID NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_lab_test_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_lab_tests" (
    "id" UUID NOT NULL,
    "labId" UUID NOT NULL,
    "categoryId" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "sampleType" "SampleType" NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "tatDays" INTEGER NOT NULL,
    "sampleGuide" VARCHAR(300) NOT NULL,
    "pickupInstructions" VARCHAR(500),
    "timelineSteps" JSONB,
    "resultTemplate" "LabResultTemplate" NOT NULL,
    "resultConfig" JSONB,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_lab_tests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_lab_pickup_slots" (
    "id" UUID NOT NULL,
    "labId" UUID NOT NULL,
    "territoryCode" VARCHAR(40),
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "capacity" INTEGER NOT NULL,
    "booked" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_lab_pickup_slots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_lab_bookings" (
    "id" UUID NOT NULL,
    "bookingNo" VARCHAR(16) NOT NULL,
    "farmId" UUID NOT NULL,
    "farmerUserId" UUID NOT NULL,
    "shedId" UUID NOT NULL,
    "flockId" UUID NOT NULL,
    "shedName" VARCHAR(60) NOT NULL,
    "birdType" VARCHAR(20) NOT NULL,
    "labId" UUID NOT NULL,
    "labName" VARCHAR(120) NOT NULL,
    "pickupSlotId" UUID NOT NULL,
    "requestedBy" "LabRequestedBy" NOT NULL,
    "requestedByUserId" UUID NOT NULL,
    "vetId" UUID,
    "consultationId" UUID,
    "note" VARCHAR(500),
    "amount" DECIMAL(14,2) NOT NULL,
    "status" "LabBookingStatus" NOT NULL,
    "prevStatus" "LabBookingStatus",
    "statusReason" VARCHAR(300),
    "accessionNo" VARCHAR(40),
    "paymentId" UUID,
    "paymentExpiresAt" TIMESTAMP(3),
    "consentExpiresAt" TIMESTAMP(3),
    "slotReleasedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "kitDispatchedAt" TIMESTAMP(3),
    "scheduledAt" TIMESTAMP(3),
    "collectedAt" TIMESTAMP(3),
    "atLabAt" TIMESTAMP(3),
    "testingAt" TIMESTAMP(3),
    "resultReadyAt" TIMESTAMP(3),
    "resultViewedAt" TIMESTAMP(3),
    "refundStatus" "ConsultRefundStatus",
    "refundAmount" DECIMAL(14,2),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_lab_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_lab_booking_items" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "testId" UUID NOT NULL,
    "testName" VARCHAR(120) NOT NULL,
    "categoryName" VARCHAR(60) NOT NULL,
    "sampleType" "SampleType" NOT NULL,
    "price" DECIMAL(14,2) NOT NULL,
    "tatDays" INTEGER NOT NULL,
    "resultTemplate" "LabResultTemplate" NOT NULL,
    "resultConfig" JSONB,

    CONSTRAINT "vet_lab_booking_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_lab_results" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "itemId" UUID NOT NULL,
    "status" "LabResultStatus" NOT NULL DEFAULT 'ENTERED',
    "data" JSONB NOT NULL,
    "remarks" VARCHAR(1000),
    "enteredBy" UUID NOT NULL,
    "enteredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedBy" UUID,
    "releasedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "vet_lab_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_lab_events" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "actorUserId" UUID,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_lab_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vet_lab_test_categories_code_key" ON "vet_lab_test_categories"("code");

-- CreateIndex
CREATE INDEX "vet_lab_tests_categoryId_active_idx" ON "vet_lab_tests"("categoryId", "active");

-- CreateIndex
CREATE INDEX "vet_lab_tests_labId_idx" ON "vet_lab_tests"("labId");

-- CreateIndex
CREATE INDEX "vet_lab_pickup_slots_startsAt_active_idx" ON "vet_lab_pickup_slots"("startsAt", "active");

-- CreateIndex
CREATE UNIQUE INDEX "vet_lab_bookings_bookingNo_key" ON "vet_lab_bookings"("bookingNo");

-- CreateIndex
CREATE INDEX "vet_lab_bookings_farmId_createdAt_idx" ON "vet_lab_bookings"("farmId", "createdAt");

-- CreateIndex
CREATE INDEX "vet_lab_bookings_status_paymentExpiresAt_idx" ON "vet_lab_bookings"("status", "paymentExpiresAt");

-- CreateIndex
CREATE INDEX "vet_lab_bookings_status_consentExpiresAt_idx" ON "vet_lab_bookings"("status", "consentExpiresAt");

-- CreateIndex
CREATE INDEX "vet_lab_bookings_labId_status_idx" ON "vet_lab_bookings"("labId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "vet_lab_booking_items_bookingId_testId_key" ON "vet_lab_booking_items"("bookingId", "testId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_lab_results_itemId_key" ON "vet_lab_results"("itemId");

-- CreateIndex
CREATE INDEX "vet_lab_results_bookingId_idx" ON "vet_lab_results"("bookingId");

-- CreateIndex
CREATE INDEX "vet_lab_events_bookingId_createdAt_idx" ON "vet_lab_events"("bookingId", "createdAt");

-- ── D-63 phase 7 raw SQL ──
ALTER TABLE "vet_lab_tests" ADD CONSTRAINT "vet_lab_tests_chk" CHECK ("price" >= 0 AND "tatDays" BETWEEN 0 AND 90);
-- Pickup capacity: booked never above capacity, never below 0 (#32).
ALTER TABLE "vet_lab_pickup_slots" ADD CONSTRAINT "vet_lab_pickup_slots_chk"
  CHECK ("capacity" >= 0 AND "booked" >= 0 AND "booked" <= "capacity" AND "endsAt" > "startsAt");
ALTER TABLE "vet_lab_bookings" ADD CONSTRAINT "vet_lab_bookings_chk" CHECK (
  "amount" >= 0
  AND ("requestedBy" <> 'VET' OR "vetId" IS NOT NULL)
  AND ("status" <> 'AWAITING_FARMER_CONSENT' OR "consentExpiresAt" IS NOT NULL)
  AND ("status" <> 'PENDING_PAYMENT' OR "paymentExpiresAt" IS NOT NULL)
  AND ("status" NOT IN ('AT_LAB', 'TESTING', 'RESULT_READY', 'COMPLETED') OR "accessionNo" IS NOT NULL)
);
ALTER TABLE "vet_lab_booking_items" ADD CONSTRAINT "vet_lab_booking_items_chk" CHECK ("price" >= 0);
-- Maker ≠ checker on release.
ALTER TABLE "vet_lab_results" ADD CONSTRAINT "vet_lab_results_chk"
  CHECK ("status" <> 'RELEASED' OR ("releasedBy" IS NOT NULL AND "releasedAt" IS NOT NULL AND "releasedBy" <> "enteredBy"));
CREATE TRIGGER "vet_lab_events_append_only"
  BEFORE UPDATE OR DELETE ON "vet_lab_events"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();

-- State machine (vet_guard_transition from the phase 1 migration).
CREATE TRIGGER "vet_lab_bookings_transition"
  BEFORE UPDATE ON "vet_lab_bookings"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('lab_booking');

SET vet.allow_transition_edit = 'on';
INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES
  ('lab_booking', 'AWAITING_FARMER_CONSENT', 'PENDING_PAYMENT', NULL),
  ('lab_booking', 'AWAITING_FARMER_CONSENT', 'DECLINED', NULL),
  ('lab_booking', 'AWAITING_FARMER_CONSENT', 'CANCELLED', NULL),
  ('lab_booking', 'PENDING_PAYMENT', 'PICKUP_SCHEDULED', NULL),
  ('lab_booking', 'PENDING_PAYMENT', 'PAYMENT_FAILED', NULL),
  ('lab_booking', 'PENDING_PAYMENT', 'CANCELLED', NULL),
  ('lab_booking', 'PAYMENT_FAILED', 'PICKUP_SCHEDULED', 'LATE_CAPTURE'),
  ('lab_booking', 'PICKUP_SCHEDULED', 'SAMPLE_COLLECTED', NULL),
  ('lab_booking', 'PICKUP_SCHEDULED', 'SAMPLE_REJECTED', NULL),
  ('lab_booking', 'PICKUP_SCHEDULED', 'CANCELLED', NULL),
  ('lab_booking', 'SAMPLE_COLLECTED', 'AT_LAB', NULL),
  ('lab_booking', 'SAMPLE_COLLECTED', 'SAMPLE_REJECTED', NULL),
  ('lab_booking', 'AT_LAB', 'TESTING', NULL),
  ('lab_booking', 'AT_LAB', 'SAMPLE_REJECTED', NULL),
  ('lab_booking', 'TESTING', 'RESULT_READY', NULL),
  ('lab_booking', 'RESULT_READY', 'COMPLETED', NULL),
  ('lab_booking', 'SAMPLE_REJECTED', 'PICKUP_SCHEDULED', 'REPICKUP'),
  ('lab_booking', 'SAMPLE_REJECTED', 'CANCELLED', NULL);
RESET vet.allow_transition_edit;
