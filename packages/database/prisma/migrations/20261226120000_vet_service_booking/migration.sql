-- D-63 vet-service phase 3: booking (consultations, events, consents, attachments, per-year
-- document counters, masked-call sessions + webhook log). Local / test databases only (not Neon).

-- CreateEnum
CREATE TYPE "CallProvider" AS ENUM ('MOCK');

-- CreateEnum
CREATE TYPE "CallStatus" AS ENUM ('INITIATING', 'RINGING', 'IN_PROGRESS', 'COMPLETED', 'NO_ANSWER', 'BUSY', 'FAILED');

-- CreateEnum
CREATE TYPE "ConsultationStatus" AS ENUM ('HOLD', 'PENDING_PAYMENT', 'BOOKED', 'WAITING', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'EXPIRED', 'PAYMENT_FAILED', 'TIMED_OUT', 'CANCELLED_BY_FARMER', 'CANCELLED_BY_VET', 'NO_SHOW_FARMER', 'NO_SHOW_VET');

-- CreateEnum
CREATE TYPE "BookingType" AS ENUM ('SCHEDULED', 'INSTANT');

-- CreateEnum
CREATE TYPE "ConsentType" AS ENUM ('PURCHASES_AND_RX', 'RX_HISTORY');

-- CreateEnum
CREATE TYPE "ConsultRefundStatus" AS ENUM ('REQUESTED', 'PROCESSED', 'FAILED');

-- CreateEnum
CREATE TYPE "ConsultEventType" AS ENUM ('CREATED', 'STATUS_CHANGED', 'PREPARED', 'RESCHEDULED', 'MODE_CHANGED', 'REASSIGNED', 'REFUND_REQUESTED', 'REFUND_PROCESSED', 'REFUND_FAILED', 'PAYMENT_MISMATCH');

-- CreateEnum
CREATE TYPE "AttachmentKind" AS ENUM ('IMAGE', 'VIDEO', 'PDF');

-- CreateEnum
CREATE TYPE "VetDocKind" AS ENUM ('VC', 'RX', 'LT');

-- CreateTable
CREATE TABLE "vet_call_sessions" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "provider" "CallProvider" NOT NULL,
    "providerCallId" VARCHAR(80),
    "status" "CallStatus" NOT NULL DEFAULT 'INITIATING',
    "attempt" INTEGER NOT NULL,
    "requestedBy" "VetActorType" NOT NULL,
    "requestedById" UUID NOT NULL,
    "connectedSec" INTEGER NOT NULL DEFAULT 0,
    "answeredAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "failureReason" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_call_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_call_webhook_events" (
    "id" UUID NOT NULL,
    "providerCallId" VARCHAR(80) NOT NULL,
    "event" VARCHAR(30) NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "payload" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_call_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_doc_counters" (
    "kind" "VetDocKind" NOT NULL,
    "year" INTEGER NOT NULL,
    "lastNo" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "vet_doc_counters_pkey" PRIMARY KEY ("kind","year")
);

-- CreateTable
CREATE TABLE "consultations" (
    "id" UUID NOT NULL,
    "consultNo" VARCHAR(16) NOT NULL,
    "farmerUserId" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "shedId" UUID,
    "flockId" UUID,
    "flockSnapshot" JSONB,
    "vetId" UUID,
    "bookingType" "BookingType" NOT NULL,
    "mode" "ConsultMode" NOT NULL,
    "slotStart" TIMESTAMP(3),
    "slotEnd" TIMESTAMP(3),
    "blockedUntil" TIMESTAMP(3),
    "prevSlotStart" TIMESTAMP(3),
    "status" "ConsultationStatus" NOT NULL,
    "prevStatus" "ConsultationStatus",
    "statusReason" VARCHAR(300),
    "fee" DECIMAL(14,2) NOT NULL,
    "feeQuoteVersion" INTEGER NOT NULL,
    "paymentId" UUID,
    "holdExpiresAt" TIMESTAMP(3),
    "paymentExpiresAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "firstQueuedAt" TIMESTAMP(3),
    "assignedAt" TIMESTAMP(3),
    "assignAttempts" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "autoEnded" BOOLEAN NOT NULL DEFAULT false,
    "lastVetActivityAt" TIMESTAMP(3),
    "context" JSONB,
    "observation" VARCHAR(2000),
    "whatsappReminder" BOOLEAN NOT NULL DEFAULT false,
    "reminderSentAt" TIMESTAMP(3),
    "refundStatus" "ConsultRefundStatus",
    "refundAmount" DECIMAL(14,2),
    "cancelledBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consultation_events" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "type" "ConsultEventType" NOT NULL,
    "fromStatus" "ConsultationStatus",
    "toStatus" "ConsultationStatus",
    "actorType" "VetActorType" NOT NULL,
    "actorId" UUID,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consultation_consents" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "type" "ConsentType" NOT NULL,
    "granted" BOOLEAN NOT NULL,
    "actorUserId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consultation_consents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consult_attachments" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "kind" "AttachmentKind" NOT NULL,
    "mediaKey" VARCHAR(300) NOT NULL,
    "mime" VARCHAR(100) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "fileName" VARCHAR(200),
    "uploadedBy" UUID NOT NULL,
    "removedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consult_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vet_call_sessions_providerCallId_key" ON "vet_call_sessions"("providerCallId");

-- CreateIndex
CREATE INDEX "vet_call_sessions_consultationId_createdAt_idx" ON "vet_call_sessions"("consultationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "vet_call_sessions_consultationId_attempt_key" ON "vet_call_sessions"("consultationId", "attempt");

-- CreateIndex
CREATE UNIQUE INDEX "vet_call_webhook_events_providerCallId_event_key" ON "vet_call_webhook_events"("providerCallId", "event");

-- CreateIndex
CREATE UNIQUE INDEX "consultations_consultNo_key" ON "consultations"("consultNo");

-- CreateIndex
CREATE UNIQUE INDEX "consultations_paymentId_key" ON "consultations"("paymentId");

-- CreateIndex
CREATE INDEX "consultations_farmerUserId_createdAt_idx" ON "consultations"("farmerUserId", "createdAt");

-- CreateIndex
CREATE INDEX "consultations_farmId_createdAt_idx" ON "consultations"("farmId", "createdAt");

-- CreateIndex
CREATE INDEX "consultations_vetId_slotStart_idx" ON "consultations"("vetId", "slotStart");

-- CreateIndex
CREATE INDEX "consultations_status_holdExpiresAt_idx" ON "consultations"("status", "holdExpiresAt");

-- CreateIndex
CREATE INDEX "consultations_status_paymentExpiresAt_idx" ON "consultations"("status", "paymentExpiresAt");

-- CreateIndex
CREATE INDEX "consultations_status_firstQueuedAt_idx" ON "consultations"("status", "firstQueuedAt");

-- CreateIndex
CREATE INDEX "consultations_status_slotStart_idx" ON "consultations"("status", "slotStart");

-- CreateIndex
CREATE INDEX "consultation_events_consultationId_createdAt_idx" ON "consultation_events"("consultationId", "createdAt");

-- CreateIndex
CREATE INDEX "consultation_consents_consultationId_type_createdAt_idx" ON "consultation_consents"("consultationId", "type", "createdAt");

-- CreateIndex
CREATE INDEX "consult_attachments_consultationId_idx" ON "consult_attachments"("consultationId");


-- ── D-63 phase 3 raw SQL (Prisma cannot express these) ──

-- No double booking (D-63 #1 / #2): holds + paying + booked + live sessions of one vet never
-- overlap. blockedUntil (= slotEnd + buffer) is written with the row, so the range is immutable;
-- instant requests without a slot (NULL) never enter the constraint. Timestamps are UTC
-- timestamp(3) → tsrange. Writes that can enter this set run in a SAVEPOINT (23P01 → SLOT_TAKEN).
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_no_overlap" EXCLUDE USING gist (
  "vetId" WITH =,
  tsrange("slotStart", "blockedUntil", '[)') WITH &&
) WHERE ("status" IN ('HOLD', 'PENDING_PAYMENT', 'BOOKED', 'ASSIGNED', 'IN_PROGRESS')
  AND "slotStart" IS NOT NULL);

-- One HOLD per farmer (a new hold expires the old one first, in the same transaction; only two
-- truly parallel holds collide → 23505 → 409 HOLD_IN_PROGRESS).
CREATE UNIQUE INDEX "consultations_one_hold_per_farmer" ON "consultations" ("farmerUserId")
  WHERE "status" = 'HOLD';
-- One open instant request per farmer (#7) → 409 INSTANT_ALREADY_OPEN.
CREATE UNIQUE INDEX "consultations_one_open_instant_per_farmer" ON "consultations" ("farmerUserId")
  WHERE "bookingType" = 'INSTANT' AND "status" IN ('PENDING_PAYMENT', 'WAITING', 'ASSIGNED');
-- One live consult per vet (#23) → 409 VET_BUSY.
CREATE UNIQUE INDEX "consultations_one_live_per_vet" ON "consultations" ("vetId")
  WHERE "status" IN ('ASSIGNED', 'IN_PROGRESS');

-- Row shape (#21). Slots come as a set; a slot needs a vet.
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_slot_shape_chk" CHECK (
  ("slotStart" IS NULL) = ("slotEnd" IS NULL)
  AND ("slotStart" IS NULL) = ("blockedUntil" IS NULL)
  AND ("slotStart" IS NULL OR ("slotEnd" > "slotStart" AND "blockedUntil" >= "slotEnd"))
  AND ("slotStart" IS NULL OR "vetId" IS NOT NULL)
);
-- A scheduled consult always has its vet and slot; HOLD is scheduled-only, WAITING / ASSIGNED
-- instant-only.
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_scheduled_chk" CHECK (
  "bookingType" <> 'SCHEDULED' OR ("slotStart" IS NOT NULL AND "status" NOT IN ('WAITING', 'ASSIGNED'))
);
-- Instant: slots from ASSIGNED on; none while paying / waiting; cancels and NO_SHOW_VET keep
-- whatever they had (reached from WAITING = none, from ASSIGNED = the session slot).
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_instant_chk" CHECK (
  "bookingType" <> 'INSTANT'
  OR ("status" IN ('ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'NO_SHOW_FARMER') AND "slotStart" IS NOT NULL)
  OR ("status" IN ('PENDING_PAYMENT', 'WAITING', 'PAYMENT_FAILED', 'TIMED_OUT')
    AND "slotStart" IS NULL AND "vetId" IS NULL)
  OR "status" IN ('CANCELLED_BY_FARMER', 'CANCELLED_BY_VET', 'NO_SHOW_VET')
);
ALTER TABLE "consultations" ADD CONSTRAINT "consultations_values_chk" CHECK (
  "consultNo" ~ '^VC-[0-9]{2}-[0-9]{4,}$'
  AND "fee" >= 0
  AND ("refundAmount" IS NULL OR "refundAmount" >= 0)
  AND ("refundStatus" IS NULL) = ("refundAmount" IS NULL)
  AND "assignAttempts" >= 0
  AND "feeQuoteVersion" >= 0
  AND ("status" <> 'PAYMENT_FAILED' OR "failedAt" IS NOT NULL)
  AND ("status" NOT IN ('WAITING', 'ASSIGNED') OR "firstQueuedAt" IS NOT NULL)
);
ALTER TABLE "vet_doc_counters" ADD CONSTRAINT "vet_doc_counters_chk"
  CHECK ("lastNo" >= 0 AND "year" BETWEEN 2000 AND 2999);
ALTER TABLE "consult_attachments" ADD CONSTRAINT "consult_attachments_size_chk"
  CHECK ("sizeBytes" > 0);
ALTER TABLE "vet_call_sessions" ADD CONSTRAINT "vet_call_sessions_chk"
  CHECK ("attempt" >= 1 AND "connectedSec" >= 0);

-- History, consents and the telephony log are append-only (vet_append_only from phase 1).
CREATE TRIGGER "consultation_events_append_only"
  BEFORE UPDATE OR DELETE ON "consultation_events"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();
CREATE TRIGGER "consultation_consents_append_only"
  BEFORE UPDATE OR DELETE ON "consultation_consents"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();
CREATE TRIGGER "vet_call_webhook_events_append_only"
  BEFORE UPDATE OR DELETE ON "vet_call_webhook_events"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();

-- State machine (vet_guard_transition from the phase 1 migration).
CREATE TRIGGER "consultations_transition"
  BEFORE UPDATE ON "consultations"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('consultation');

SET vet.allow_transition_edit = 'on';
INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES
  ('consultation', 'HOLD', 'PENDING_PAYMENT', NULL),
  ('consultation', 'HOLD', 'EXPIRED', NULL),
  ('consultation', 'HOLD', 'CANCELLED_BY_FARMER', NULL),
  ('consultation', 'PENDING_PAYMENT', 'BOOKED', NULL),
  ('consultation', 'PENDING_PAYMENT', 'WAITING', NULL),
  ('consultation', 'PENDING_PAYMENT', 'PAYMENT_FAILED', NULL),
  ('consultation', 'PENDING_PAYMENT', 'CANCELLED_BY_FARMER', NULL),
  ('consultation', 'PENDING_PAYMENT', 'CANCELLED_BY_VET', NULL),
  ('consultation', 'PAYMENT_FAILED', 'BOOKED', 'LATE_CAPTURE'),
  ('consultation', 'BOOKED', 'IN_PROGRESS', NULL),
  ('consultation', 'BOOKED', 'CANCELLED_BY_FARMER', NULL),
  ('consultation', 'BOOKED', 'CANCELLED_BY_VET', NULL),
  ('consultation', 'BOOKED', 'NO_SHOW_FARMER', NULL),
  ('consultation', 'BOOKED', 'NO_SHOW_VET', NULL),
  ('consultation', 'WAITING', 'ASSIGNED', NULL),
  ('consultation', 'WAITING', 'TIMED_OUT', NULL),
  ('consultation', 'WAITING', 'CANCELLED_BY_FARMER', NULL),
  ('consultation', 'WAITING', 'CANCELLED_BY_VET', NULL),
  ('consultation', 'ASSIGNED', 'IN_PROGRESS', NULL),
  ('consultation', 'ASSIGNED', 'WAITING', 'ASSIGN_TIMEOUT'),
  ('consultation', 'ASSIGNED', 'NO_SHOW_VET', NULL),
  ('consultation', 'ASSIGNED', 'CANCELLED_BY_FARMER', NULL),
  ('consultation', 'ASSIGNED', 'CANCELLED_BY_VET', NULL),
  ('consultation', 'IN_PROGRESS', 'COMPLETED', NULL),
  ('consultation', 'IN_PROGRESS', 'NO_SHOW_FARMER', NULL),
  ('consultation', 'IN_PROGRESS', 'NO_SHOW_VET', NULL);
RESET vet.allow_transition_edit;
