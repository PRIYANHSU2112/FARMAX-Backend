-- D-63 vet-service phase 5: clinical notes + addenda, follow-ups, prescriptions (signed, frozen after
-- issue), items, flocks, warnings, templates, outside prescriptions, outcomes, share tokens.
-- Local / test databases only (not Neon).

-- CreateEnum
CREATE TYPE "FollowUpType" AS ENUM ('FIELD_VISIT', 'REVIEW_CONSULT', 'LAB');

-- CreateEnum
CREATE TYPE "FollowUpStatus" AS ENUM ('CONDITIONAL', 'CONFIRMED', 'NOT_NEEDED', 'DONE');

-- CreateEnum
CREATE TYPE "RxStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PARTLY_DISPENSED', 'FULLY_DISPENSED', 'EXPIRED', 'CANCELLED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "RxSource" AS ENUM ('PANEL', 'OUTSIDE_COUNTERSIGNED');

-- CreateEnum
CREATE TYPE "RxRoute" AS ENUM ('WATER', 'FEED', 'ORAL', 'INJECTION', 'SPRAY', 'EYE_DROP', 'TOPICAL');

-- CreateEnum
CREATE TYPE "RxFrequency" AS ENUM ('ONCE', 'DAILY', 'TWICE_DAILY', 'THRICE_DAILY', 'ALTERNATE_DAYS', 'WEEKLY');

-- CreateEnum
CREATE TYPE "DoseUnit" AS ENUM ('MG_PER_KG_PER_DAY', 'MG_PER_KG_PER_DOSE', 'ML_PER_L_WATER', 'G_PER_L_WATER', 'G_PER_KG_FEED', 'DOSE_PER_BIRD');

-- CreateEnum
CREATE TYPE "RxWarningType" AS ENUM ('DUPLICATE_THERAPY', 'INTERACTION', 'OFF_LABEL');

-- CreateEnum
CREATE TYPE "RxWarningStatus" AS ENUM ('SHOWN', 'OVERRIDDEN', 'CHANGED');

-- CreateEnum
CREATE TYPE "OutsideRxStatus" AS ENUM ('UPLOADED', 'UNDER_REVIEW', 'COUNTERSIGNED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ShareTokenKind" AS ENUM ('RX', 'SAFE_DATES');

-- CreateTable
CREATE TABLE "vet_clinical_notes" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "history" VARCHAR(4000),
    "observations" VARCHAR(4000),
    "provisionalDiagnosis" VARCHAR(300),
    "differentials" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "advice" VARCHAR(4000),
    "finalizedAt" TIMESTAMP(3),
    "reminderStage" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_clinical_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_clinical_note_addenda" (
    "id" UUID NOT NULL,
    "noteId" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "text" VARCHAR(2000) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_clinical_note_addenda_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_follow_ups" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "type" "FollowUpType" NOT NULL,
    "status" "FollowUpStatus" NOT NULL,
    "prevStatus" "FollowUpStatus",
    "dueDate" DATE,
    "condition" VARCHAR(300),
    "note" VARCHAR(500),
    "labTestName" VARCHAR(120),
    "decidedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_follow_ups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_prescriptions" (
    "id" UUID NOT NULL,
    "rxNo" VARCHAR(16),
    "farmId" UUID NOT NULL,
    "farmerUserId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "consultationId" UUID,
    "source" "RxSource" NOT NULL DEFAULT 'PANEL',
    "outsideRxId" UUID,
    "provisionalDiagnosis" VARCHAR(300) NOT NULL,
    "isAntimicrobial" BOOLEAN NOT NULL DEFAULT false,
    "notes" VARCHAR(1000),
    "validDays" INTEGER NOT NULL,
    "issuedAt" TIMESTAMP(3),
    "validTill" DATE,
    "status" "RxStatus" NOT NULL DEFAULT 'DRAFT',
    "prevStatus" "RxStatus",
    "statusReason" VARCHAR(300),
    "signatureHash" CHAR(64),
    "signKid" VARCHAR(16),
    "signedPayload" JSONB,
    "repeatConfig" JSONB,
    "pdfKey" VARCHAR(300),
    "supersedesId" UUID,
    "supersededById" UUID,
    "createdBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_prescriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_prescription_flocks" (
    "id" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "shedId" UUID NOT NULL,
    "flockId" UUID NOT NULL,
    "shedName" VARCHAR(60) NOT NULL,
    "birdType" VARCHAR(20) NOT NULL,
    "ageDays" INTEGER NOT NULL,
    "strengthSnapshot" INTEGER NOT NULL,
    "affectedCount" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_prescription_flocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_items" (
    "id" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "variantId" UUID NOT NULL,
    "productId" UUID NOT NULL,
    "productName" VARCHAR(200) NOT NULL,
    "manufacturerName" VARCHAR(160),
    "activeText" VARCHAR(300) NOT NULL,
    "molecules" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "imageUrl" VARCHAR(500),
    "packSize" DECIMAL(12,3) NOT NULL,
    "packUnit" VARCHAR(20) NOT NULL,
    "isAntimicrobial" BOOLEAN NOT NULL DEFAULT false,
    "dose" DECIMAL(12,3) NOT NULL,
    "doseUnit" "DoseUnit" NOT NULL,
    "route" "RxRoute" NOT NULL,
    "frequency" "RxFrequency" NOT NULL,
    "timesPerDay" INTEGER NOT NULL,
    "durationDays" INTEGER NOT NULL,
    "calcInputs" JSONB NOT NULL,
    "formulaText" VARCHAR(500) NOT NULL,
    "prescribedQty" DECIMAL(14,3) NOT NULL,
    "labelEggDays" INTEGER,
    "labelMeatDays" INTEGER,
    "withdrawalEggDays" INTEGER NOT NULL,
    "withdrawalMeatDays" INTEGER NOT NULL,
    "overrideReason" VARCHAR(300),
    "instructions" VARCHAR(500),

    CONSTRAINT "vet_rx_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_warnings" (
    "id" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "lineNo" INTEGER,
    "type" "RxWarningType" NOT NULL,
    "status" "RxWarningStatus" NOT NULL,
    "message" VARCHAR(300) NOT NULL,
    "relatedRxId" UUID,
    "overrideReason" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "vet_rx_warnings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_templates" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "diseaseCode" VARCHAR(40),
    "notes" VARCHAR(500),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_rx_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_template_items" (
    "id" UUID NOT NULL,
    "templateId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "variantId" UUID NOT NULL,
    "dose" DECIMAL(12,3) NOT NULL,
    "doseUnit" "DoseUnit" NOT NULL,
    "route" "RxRoute" NOT NULL,
    "frequency" "RxFrequency" NOT NULL,
    "durationDays" INTEGER NOT NULL,
    "withdrawalEggDays" INTEGER,
    "withdrawalMeatDays" INTEGER,
    "instructions" VARCHAR(500),

    CONSTRAINT "vet_rx_template_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_outside_prescriptions" (
    "id" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "farmerUserId" UUID NOT NULL,
    "flockId" UUID,
    "note" VARCHAR(1000),
    "files" JSONB NOT NULL,
    "status" "OutsideRxStatus" NOT NULL DEFAULT 'UPLOADED',
    "prevStatus" "OutsideRxStatus",
    "reviewerVetId" UUID,
    "assignedBy" UUID,
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(300),
    "rxId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_outside_prescriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_rx_outcomes" (
    "id" UUID NOT NULL,
    "rxId" UUID NOT NULL,
    "initialAssessment" VARCHAR(1000),
    "recoveryRatePct" DECIMAL(5,2),
    "mortalityStoppedDay" INTEGER,
    "waterIntakePct" DECIMAL(5,2),
    "notes" VARCHAR(1000),
    "clearanceCertifiedOn" DATE,
    "clearanceText" VARCHAR(500),
    "updatedBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_rx_outcomes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_share_tokens" (
    "id" UUID NOT NULL,
    "kind" "ShareTokenKind" NOT NULL,
    "targetId" UUID NOT NULL,
    "scope" JSONB,
    "createdBy" UUID NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_share_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vet_clinical_notes_consultationId_key" ON "vet_clinical_notes"("consultationId");

-- CreateIndex
CREATE INDEX "vet_clinical_notes_finalizedAt_idx" ON "vet_clinical_notes"("finalizedAt");

-- CreateIndex
CREATE INDEX "vet_clinical_note_addenda_noteId_createdAt_idx" ON "vet_clinical_note_addenda"("noteId", "createdAt");

-- CreateIndex
CREATE INDEX "vet_follow_ups_consultationId_idx" ON "vet_follow_ups"("consultationId");

-- CreateIndex
CREATE INDEX "vet_follow_ups_farmId_status_idx" ON "vet_follow_ups"("farmId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "vet_prescriptions_rxNo_key" ON "vet_prescriptions"("rxNo");

-- CreateIndex
CREATE INDEX "vet_prescriptions_farmId_status_createdAt_idx" ON "vet_prescriptions"("farmId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "vet_prescriptions_vetId_createdAt_idx" ON "vet_prescriptions"("vetId", "createdAt");

-- CreateIndex
CREATE INDEX "vet_prescriptions_consultationId_idx" ON "vet_prescriptions"("consultationId");

-- CreateIndex
CREATE INDEX "vet_prescriptions_status_validTill_idx" ON "vet_prescriptions"("status", "validTill");

-- CreateIndex
CREATE INDEX "vet_prescription_flocks_flockId_idx" ON "vet_prescription_flocks"("flockId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_prescription_flocks_rxId_flockId_key" ON "vet_prescription_flocks"("rxId", "flockId");

-- CreateIndex
CREATE INDEX "vet_rx_items_variantId_idx" ON "vet_rx_items"("variantId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_rx_items_rxId_lineNo_key" ON "vet_rx_items"("rxId", "lineNo");

-- CreateIndex
CREATE INDEX "vet_rx_warnings_rxId_idx" ON "vet_rx_warnings"("rxId");

-- CreateIndex
CREATE INDEX "vet_rx_warnings_type_createdAt_idx" ON "vet_rx_warnings"("type", "createdAt");

-- CreateIndex
CREATE INDEX "vet_rx_templates_active_name_idx" ON "vet_rx_templates"("active", "name");

-- CreateIndex
CREATE UNIQUE INDEX "vet_rx_template_items_templateId_lineNo_key" ON "vet_rx_template_items"("templateId", "lineNo");

-- CreateIndex
CREATE INDEX "vet_outside_prescriptions_farmId_createdAt_idx" ON "vet_outside_prescriptions"("farmId", "createdAt");

-- CreateIndex
CREATE INDEX "vet_outside_prescriptions_status_createdAt_idx" ON "vet_outside_prescriptions"("status", "createdAt");

-- CreateIndex
CREATE INDEX "vet_outside_prescriptions_reviewerVetId_status_idx" ON "vet_outside_prescriptions"("reviewerVetId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "vet_rx_outcomes_rxId_key" ON "vet_rx_outcomes"("rxId");

-- CreateIndex
CREATE INDEX "vet_share_tokens_kind_targetId_idx" ON "vet_share_tokens"("kind", "targetId");


-- ── D-63 phase 5 raw SQL ──

-- Notes: immutable once finalized (later changes are addenda).
CREATE OR REPLACE FUNCTION vet_clinical_notes_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'vet_clinical_notes cannot be deleted';
  END IF;
  IF OLD."finalizedAt" IS NOT NULL AND (
       NEW."history" IS DISTINCT FROM OLD."history"
    OR NEW."observations" IS DISTINCT FROM OLD."observations"
    OR NEW."provisionalDiagnosis" IS DISTINCT FROM OLD."provisionalDiagnosis"
    OR NEW."differentials" IS DISTINCT FROM OLD."differentials"
    OR NEW."advice" IS DISTINCT FROM OLD."advice"
    OR NEW."finalizedAt" IS DISTINCT FROM OLD."finalizedAt"
    OR NEW."vetId" IS DISTINCT FROM OLD."vetId"
    OR NEW."consultationId" IS DISTINCT FROM OLD."consultationId") THEN
    RAISE EXCEPTION 'finalized clinical notes are immutable; add an addendum';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "vet_clinical_notes_guard"
  BEFORE UPDATE OR DELETE ON "vet_clinical_notes"
  FOR EACH ROW EXECUTE FUNCTION vet_clinical_notes_guard();
CREATE TRIGGER "vet_clinical_note_addenda_append_only"
  BEFORE UPDATE OR DELETE ON "vet_clinical_note_addenda"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();

-- Prescriptions: once issued the signed columns are frozen (#26); status, pdfKey, supersededById,
-- repeatConfig bookkeeping and version stay writable. Never deleted.
CREATE OR REPLACE FUNCTION vet_prescriptions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'vet_prescriptions cannot be deleted';
  END IF;
  IF OLD."status" <> 'DRAFT' AND (
       NEW."rxNo" IS DISTINCT FROM OLD."rxNo"
    OR NEW."farmId" IS DISTINCT FROM OLD."farmId"
    OR NEW."vetId" IS DISTINCT FROM OLD."vetId"
    OR NEW."consultationId" IS DISTINCT FROM OLD."consultationId"
    OR NEW."provisionalDiagnosis" IS DISTINCT FROM OLD."provisionalDiagnosis"
    OR NEW."isAntimicrobial" IS DISTINCT FROM OLD."isAntimicrobial"
    OR NEW."issuedAt" IS DISTINCT FROM OLD."issuedAt"
    OR NEW."validTill" IS DISTINCT FROM OLD."validTill"
    OR NEW."validDays" IS DISTINCT FROM OLD."validDays"
    OR NEW."signatureHash" IS DISTINCT FROM OLD."signatureHash"
    OR NEW."signKid" IS DISTINCT FROM OLD."signKid"
    OR NEW."signedPayload" IS DISTINCT FROM OLD."signedPayload") THEN
    RAISE EXCEPTION 'issued prescriptions are immutable (signed columns); supersede instead';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "vet_prescriptions_guard"
  BEFORE UPDATE OR DELETE ON "vet_prescriptions"
  FOR EACH ROW EXECUTE FUNCTION vet_prescriptions_guard();

-- Items and flocks are part of the signed prescription: no change once the parent is issued.
CREATE OR REPLACE FUNCTION vet_rx_children_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_status text;
BEGIN
  SELECT "status"::text INTO parent_status FROM "vet_prescriptions"
    WHERE "id" = (CASE WHEN TG_OP = 'DELETE' THEN OLD."rxId" ELSE NEW."rxId" END);
  IF parent_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION '% of an issued prescription is immutable', TG_TABLE_NAME;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW."rxId" IS DISTINCT FROM OLD."rxId" THEN
    RAISE EXCEPTION '%.rxId is immutable', TG_TABLE_NAME;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER "vet_rx_items_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "vet_rx_items"
  FOR EACH ROW EXECUTE FUNCTION vet_rx_children_guard();
CREATE TRIGGER "vet_prescription_flocks_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "vet_prescription_flocks"
  FOR EACH ROW EXECUTE FUNCTION vet_rx_children_guard();

ALTER TABLE "vet_prescriptions" ADD CONSTRAINT "vet_prescriptions_chk" CHECK (
  "validDays" BETWEEN 1 AND 365
  AND ("status" = 'DRAFT' OR ("rxNo" IS NOT NULL AND "issuedAt" IS NOT NULL AND "validTill" IS NOT NULL
    AND "signatureHash" IS NOT NULL AND "signKid" IS NOT NULL AND "signedPayload" IS NOT NULL))
  AND ("rxNo" IS NULL OR "rxNo" ~ '^RX-[0-9]{2}-[0-9]{4,}$')
);
ALTER TABLE "vet_prescription_flocks" ADD CONSTRAINT "vet_prescription_flocks_chk"
  CHECK ("affectedCount" >= 1 AND "affectedCount" <= "strengthSnapshot" AND "ageDays" >= 0);
ALTER TABLE "vet_rx_items" ADD CONSTRAINT "vet_rx_items_chk" CHECK (
  "lineNo" >= 1 AND "dose" > 0 AND "prescribedQty" > 0 AND "packSize" > 0
  AND "timesPerDay" BETWEEN 1 AND 6 AND "durationDays" BETWEEN 1 AND 120
  AND "withdrawalEggDays" >= 0 AND "withdrawalMeatDays" >= 0
  AND ("labelEggDays" IS NULL OR "withdrawalEggDays" >= "labelEggDays")
  AND ("labelMeatDays" IS NULL OR "withdrawalMeatDays" >= "labelMeatDays")
);
ALTER TABLE "vet_rx_template_items" ADD CONSTRAINT "vet_rx_template_items_chk"
  CHECK ("lineNo" >= 1 AND "dose" > 0 AND "durationDays" BETWEEN 1 AND 120);
ALTER TABLE "vet_rx_outcomes" ADD CONSTRAINT "vet_rx_outcomes_chk" CHECK (
  ("recoveryRatePct" IS NULL OR "recoveryRatePct" BETWEEN 0 AND 100)
  AND ("waterIntakePct" IS NULL OR "waterIntakePct" BETWEEN 0 AND 300)
  AND ("mortalityStoppedDay" IS NULL OR "mortalityStoppedDay" >= 0)
);
ALTER TABLE "vet_outside_prescriptions" ADD CONSTRAINT "vet_outside_prescriptions_chk" CHECK (
  ("status" <> 'COUNTERSIGNED' OR "rxId" IS NOT NULL)
  AND ("status" <> 'UNDER_REVIEW' OR "reviewerVetId" IS NOT NULL)
);
ALTER TABLE "vet_follow_ups" ADD CONSTRAINT "vet_follow_ups_chk"
  CHECK ("type" <> 'LAB' OR "labTestName" IS NOT NULL);

-- State machines (vet_guard_transition from the phase 1 migration).
CREATE TRIGGER "vet_follow_ups_transition"
  BEFORE UPDATE ON "vet_follow_ups"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('follow_up');
CREATE TRIGGER "vet_prescriptions_transition"
  BEFORE UPDATE ON "vet_prescriptions"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('prescription');
CREATE TRIGGER "vet_outside_prescriptions_transition"
  BEFORE UPDATE ON "vet_outside_prescriptions"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('outside_rx');

SET vet.allow_transition_edit = 'on';
INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES
  ('follow_up', 'CONDITIONAL', 'CONFIRMED', NULL),
  ('follow_up', 'CONDITIONAL', 'NOT_NEEDED', NULL),
  ('follow_up', 'CONDITIONAL', 'DONE', NULL),
  ('follow_up', 'CONFIRMED', 'DONE', NULL),
  ('follow_up', 'CONFIRMED', 'NOT_NEEDED', NULL),
  ('prescription', 'DRAFT', 'ACTIVE', NULL),
  ('prescription', 'DRAFT', 'CANCELLED', NULL),
  ('prescription', 'ACTIVE', 'PARTLY_DISPENSED', NULL),
  ('prescription', 'ACTIVE', 'FULLY_DISPENSED', NULL),
  ('prescription', 'PARTLY_DISPENSED', 'FULLY_DISPENSED', NULL),
  ('prescription', 'FULLY_DISPENSED', 'PARTLY_DISPENSED', NULL),
  ('prescription', 'PARTLY_DISPENSED', 'ACTIVE', NULL),
  ('prescription', 'FULLY_DISPENSED', 'ACTIVE', NULL),
  ('prescription', 'ACTIVE', 'EXPIRED', NULL),
  ('prescription', 'PARTLY_DISPENSED', 'EXPIRED', NULL),
  ('prescription', 'ACTIVE', 'CANCELLED', NULL),
  ('prescription', 'PARTLY_DISPENSED', 'CANCELLED', NULL),
  ('prescription', 'FULLY_DISPENSED', 'CANCELLED', NULL),
  ('prescription', 'ACTIVE', 'SUPERSEDED', NULL),
  ('prescription', 'PARTLY_DISPENSED', 'SUPERSEDED', NULL),
  ('prescription', 'FULLY_DISPENSED', 'SUPERSEDED', NULL),
  ('outside_rx', 'UPLOADED', 'UNDER_REVIEW', NULL),
  ('outside_rx', 'UPLOADED', 'REJECTED', NULL),
  ('outside_rx', 'UNDER_REVIEW', 'COUNTERSIGNED', NULL),
  ('outside_rx', 'UNDER_REVIEW', 'REJECTED', NULL);
RESET vet.allow_transition_edit;
