-- D-63 vet-service, phase 2: vet profiles + documents, availability (rules, time off,
-- holidays), freelance applications, option lists, settings, favourites.
-- Local (5433) only until the user applies it to Neon.

-- CreateEnum
CREATE TYPE "VetApplicationStatus" AS ENUM ('SUBMITTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "VetOptionKind" AS ENUM ('SPECIALITY', 'LANGUAGE', 'DISEASE_TAG', 'REVIEW_TAG');

-- CreateEnum
CREATE TYPE "VetKind" AS ENUM ('WAREHOUSE', 'FREELANCE');

-- CreateEnum
CREATE TYPE "VetStatus" AS ENUM ('ACTIVE', 'ON_LEAVE', 'BLOCKED', 'INACTIVE');

-- CreateEnum
CREATE TYPE "VetServiceType" AS ENUM ('PANEL', 'FIELD');

-- CreateEnum
CREATE TYPE "ConsultMode" AS ENUM ('VOICE', 'CHAT', 'VIDEO');

-- CreateEnum
CREATE TYPE "VetDocumentType" AS ENUM ('CERTIFICATE', 'EDUCATION');

-- CreateTable
CREATE TABLE "vet_applications" (
    "id" UUID NOT NULL,
    "applicantUserId" UUID NOT NULL,
    "phone" VARCHAR(20) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "email" VARCHAR(254),
    "degrees" TEXT[],
    "title" VARCHAR(80),
    "about" VARCHAR(1000),
    "specialities" TEXT[],
    "languages" TEXT[],
    "territoryCodes" TEXT[],
    "modes" "ConsultMode"[],
    "practiceSince" SMALLINT,
    "clinicName" VARCHAR(120),
    "clinicAddress" VARCHAR(300),
    "registrationNo" VARCHAR(40) NOT NULL,
    "council" VARCHAR(80) NOT NULL,
    "registrationValidTill" DATE NOT NULL,
    "documents" JSONB NOT NULL,
    "status" "VetApplicationStatus" NOT NULL DEFAULT 'SUBMITTED',
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "rejectReason" VARCHAR(500),
    "vetId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_availability_rules" (
    "id" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "weekday" SMALLINT NOT NULL,
    "startMinute" SMALLINT NOT NULL,
    "endMinute" SMALLINT NOT NULL,
    "slotMinutes" SMALLINT NOT NULL,
    "modes" "ConsultMode"[],
    "validFrom" DATE,
    "validTo" DATE,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_availability_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_availability_versions" (
    "vetId" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_availability_versions_pkey" PRIMARY KEY ("vetId")
);

-- CreateTable
CREATE TABLE "vet_time_off" (
    "id" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "reason" VARCHAR(200),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_time_off_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_holidays" (
    "id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "nodeId" UUID,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_holidays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_favorites" (
    "userId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_favorites_pkey" PRIMARY KEY ("userId","vetId")
);

-- CreateTable
CREATE TABLE "vet_options" (
    "id" UUID NOT NULL,
    "kind" "VetOptionKind" NOT NULL,
    "code" VARCHAR(40) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "sortOrder" SMALLINT NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "meta" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_options_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_settings" (
    "key" VARCHAR(64) NOT NULL,
    "value" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "vets" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "kind" "VetKind" NOT NULL,
    "nodeId" UUID,
    "name" VARCHAR(80) NOT NULL,
    "photoUrl" VARCHAR(500),
    "degrees" TEXT[],
    "title" VARCHAR(80),
    "about" VARCHAR(1000),
    "specialities" TEXT[],
    "languages" TEXT[],
    "territoryCodes" TEXT[],
    "serviceTypes" "VetServiceType"[],
    "modes" "ConsultMode"[],
    "clinicName" VARCHAR(120),
    "clinicAddress" VARCHAR(300),
    "practiceSince" SMALLINT,
    "registrationNo" VARCHAR(40) NOT NULL,
    "council" VARCHAR(80) NOT NULL,
    "registrationValidTill" DATE NOT NULL,
    "registrationUpdatedBy" UUID NOT NULL,
    "registrationVerifiedAt" TIMESTAMP(3),
    "registrationVerifiedBy" UUID,
    "fee" DECIMAL(14,2) NOT NULL,
    "status" "VetStatus" NOT NULL DEFAULT 'ACTIVE',
    "prevStatus" "VetStatus",
    "statusReason" VARCHAR(500),
    "ratingSum" INTEGER NOT NULL DEFAULT 0,
    "ratingCount" INTEGER NOT NULL DEFAULT 0,
    "consultCount" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_documents" (
    "id" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "type" "VetDocumentType" NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "specialities" TEXT[],
    "mediaKey" VARCHAR(300),
    "mime" VARCHAR(100),
    "isPublic" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" SMALLINT NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vet_applications_status_createdAt_idx" ON "vet_applications"("status", "createdAt");

-- CreateIndex
CREATE INDEX "vet_applications_applicantUserId_createdAt_idx" ON "vet_applications"("applicantUserId", "createdAt");

-- CreateIndex
CREATE INDEX "vet_availability_rules_vetId_weekday_idx" ON "vet_availability_rules"("vetId", "weekday");

-- CreateIndex
CREATE INDEX "vet_time_off_vetId_endsAt_idx" ON "vet_time_off"("vetId", "endsAt");

-- CreateIndex
CREATE INDEX "vet_holidays_date_idx" ON "vet_holidays"("date");

-- CreateIndex
CREATE INDEX "vet_favorites_vetId_idx" ON "vet_favorites"("vetId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_options_kind_code_key" ON "vet_options"("kind", "code");

-- CreateIndex
CREATE UNIQUE INDEX "vets_userId_key" ON "vets"("userId");

-- CreateIndex
CREATE INDEX "vets_status_idx" ON "vets"("status");

-- CreateIndex
CREATE INDEX "vets_nodeId_idx" ON "vets"("nodeId");

-- CreateIndex
CREATE UNIQUE INDEX "vets_council_registrationNo_key" ON "vets"("council", "registrationNo");

-- CreateIndex
CREATE INDEX "vet_documents_vetId_active_type_sortOrder_idx" ON "vet_documents"("vetId", "active", "type", "sortOrder");

-- AddForeignKey
ALTER TABLE "vet_documents" ADD CONSTRAINT "vet_documents_vetId_fkey" FOREIGN KEY ("vetId") REFERENCES "vets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─────────────────────────────────────────────────────────────────────────────
-- Raw SQL (not expressible in the Prisma schema)
-- ─────────────────────────────────────────────────────────────────────────────

-- Vets: row shape
ALTER TABLE "vets" ADD CONSTRAINT "vets_kind_node_check"
  CHECK (("kind" = 'WAREHOUSE') = ("nodeId" IS NOT NULL));
ALTER TABLE "vets" ADD CONSTRAINT "vets_fee_check" CHECK ("fee" >= 0);
ALTER TABLE "vets" ADD CONSTRAINT "vets_counts_check"
  CHECK ("ratingSum" >= 0 AND "ratingCount" >= 0 AND "consultCount" >= 0
         AND "ratingSum" <= 5 * "ratingCount" AND "ratingSum" >= "ratingCount");
ALTER TABLE "vets" ADD CONSTRAINT "vets_practice_check"
  CHECK ("practiceSince" IS NULL OR "practiceSince" BETWEEN 1950 AND 2100);
ALTER TABLE "vets" ADD CONSTRAINT "vets_verified_pair_check"
  CHECK (("registrationVerifiedAt" IS NULL) = ("registrationVerifiedBy" IS NULL));
ALTER TABLE "vets" ADD CONSTRAINT "vets_lists_check"
  CHECK (cardinality("modes") > 0 AND cardinality("serviceTypes") > 0
         AND cardinality("languages") > 0 AND cardinality("degrees") > 0);
-- A certificate always has its file.
ALTER TABLE "vet_documents" ADD CONSTRAINT "vet_documents_certificate_file_check"
  CHECK ("type" <> 'CERTIFICATE' OR "mediaKey" IS NOT NULL);

-- Availability: row shape
ALTER TABLE "vet_availability_rules" ADD CONSTRAINT "vet_availability_rules_window_check"
  CHECK ("weekday" BETWEEN 1 AND 7
         AND "startMinute" >= 0 AND "startMinute" < "endMinute" AND "endMinute" <= 1440
         AND "slotMinutes" BETWEEN 5 AND 240
         AND "endMinute" - "startMinute" >= "slotMinutes"
         AND cardinality("modes") > 0
         AND ("validFrom" IS NULL OR "validTo" IS NULL OR "validFrom" <= "validTo"));
ALTER TABLE "vet_time_off" ADD CONSTRAINT "vet_time_off_range_check"
  CHECK ("startsAt" < "endsAt");
ALTER TABLE "vet_availability_versions" ADD CONSTRAINT "vet_availability_versions_check"
  CHECK ("version" >= 0);
-- One holiday per date and scope (every vet, or one warehouse).
CREATE UNIQUE INDEX "vet_holidays_date_scope_key"
  ON "vet_holidays" ("date", COALESCE("nodeId", '00000000-0000-0000-0000-000000000000'::uuid));

-- Applications: one under review per applicant and per phone.
CREATE UNIQUE INDEX "vet_applications_one_submitted_per_user_key"
  ON "vet_applications" ("applicantUserId") WHERE "status" = 'SUBMITTED';
CREATE UNIQUE INDEX "vet_applications_one_submitted_per_phone_key"
  ON "vet_applications" ("phone") WHERE "status" = 'SUBMITTED';
ALTER TABLE "vet_applications" ADD CONSTRAINT "vet_applications_decision_check"
  CHECK (("status" = 'SUBMITTED') = ("decidedAt" IS NULL)
         AND ("status" <> 'REJECTED' OR "rejectReason" IS NOT NULL));

-- Options: immutable UPPER_SNAKE codes.
ALTER TABLE "vet_options" ADD CONSTRAINT "vet_options_code_check"
  CHECK ("code" ~ '^[A-Z][A-Z0-9_]{1,39}$');
CREATE OR REPLACE FUNCTION vet_options_code_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."code" IS DISTINCT FROM OLD."code" OR NEW."kind" IS DISTINCT FROM OLD."kind" THEN
    RAISE EXCEPTION 'vet_options.kind / code are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "vet_options_code_immutable"
  BEFORE UPDATE ON "vet_options"
  FOR EACH ROW EXECUTE FUNCTION vet_options_code_immutable();

-- State machines (vet_guard_transition from the phase 1 migration).
CREATE TRIGGER "vets_transition"
  BEFORE UPDATE ON "vets"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('vet');
CREATE TRIGGER "vet_applications_transition"
  BEFORE UPDATE ON "vet_applications"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('vet_application');

-- Option seeds: English + Hindi only (no Telugu rule; admins add further languages) and the
-- Figma speciality chips. meta.productionTypes matches farm production types.
INSERT INTO "vet_options" ("id", "kind", "code", "label", "sortOrder", "meta") VALUES
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000001', 'LANGUAGE', 'EN', 'English', 10, '{}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000002', 'LANGUAGE', 'HI', 'Hindi', 20, '{}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000011', 'SPECIALITY', 'LAYERS', 'Layers', 10, '{"productionTypes":["LAYER","LAYER_BREEDER"]}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000012', 'SPECIALITY', 'BROILER_HEALTH', 'Broiler Health', 20, '{"productionTypes":["BROILER","BROILER_BREEDER"]}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000013', 'SPECIALITY', 'BREEDERS', 'Breeders', 30, '{"productionTypes":["BROILER_BREEDER","LAYER_BREEDER"]}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000014', 'SPECIALITY', 'HATCHERY', 'Hatchery', 40, '{"productionTypes":["HATCHERY"]}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000015', 'SPECIALITY', 'RESPIRATORY', 'Respiratory', 50, '{}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000016', 'SPECIALITY', 'POST_MORTEM', 'Post-mortem', 60, '{}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000017', 'SPECIALITY', 'BIOSECURITY', 'Biosecurity', 70, '{}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000018', 'SPECIALITY', 'NUTRITION', 'Nutrition', 80, '{"productionTypes":["FEED_MILL"]}'),
  ('0193a5f2-7c1e-7b2a-9f00-0c0000000019', 'SPECIALITY', 'BACKYARD', 'Backyard poultry', 90, '{"productionTypes":["BACKYARD"]}')
ON CONFLICT ("kind", "code") DO NOTHING;

-- Transition seed of the new entities (generated: transitions:sql vet vet_application)
SET vet.allow_transition_edit = 'on';
INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES
  ('vet', 'ACTIVE', 'ON_LEAVE', NULL),
  ('vet', 'ON_LEAVE', 'ACTIVE', NULL),
  ('vet', 'ACTIVE', 'BLOCKED', NULL),
  ('vet', 'ON_LEAVE', 'BLOCKED', NULL),
  ('vet', 'BLOCKED', 'ACTIVE', NULL),
  ('vet', 'ACTIVE', 'INACTIVE', NULL),
  ('vet', 'ON_LEAVE', 'INACTIVE', NULL),
  ('vet', 'BLOCKED', 'INACTIVE', NULL),
  ('vet', 'INACTIVE', 'ACTIVE', NULL),
  ('vet_application', 'SUBMITTED', 'APPROVED', NULL),
  ('vet_application', 'SUBMITTED', 'REJECTED', NULL);
RESET vet.allow_transition_edit;
