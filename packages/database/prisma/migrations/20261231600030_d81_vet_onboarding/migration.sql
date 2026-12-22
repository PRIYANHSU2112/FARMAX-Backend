-- D-81 P1: vet onboarding from the FarmX Vet app. Applications get a server DRAFT, staff review
-- (claim, request changes) and withdrawal; invites link a vet profile to the VET account of a
-- phone; vets get the linked account type, account hold, app access, onboardedVia and a
-- registration renewal. Enum values used here were committed by 20261231600020.

CREATE TYPE "VetApplicationSource" AS ENUM ('FARMER_APP', 'VET_APP');
CREATE TYPE "VetInviteStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED');
CREATE TYPE "VetOnboardedVia" AS ENUM ('ADMIN', 'SELF', 'INVITE');

-- ── Applications ──
ALTER TABLE "vet_applications"
  ADD COLUMN "source" "VetApplicationSource" NOT NULL DEFAULT 'FARMER_APP',
  ADD COLUMN "serviceAreaNote" VARCHAR(300),
  ADD COLUMN "photoUrl" VARCHAR(500),
  ADD COLUMN "declarationsVersion" VARCHAR(20),
  ADD COLUMN "declarationsAcceptedAt" TIMESTAMP(3),
  ADD COLUMN "currentStep" SMALLINT,
  ADD COLUMN "submittedAt" TIMESTAMP(3),
  ADD COLUMN "reviewerId" UUID,
  ADD COLUMN "claimedAt" TIMESTAMP(3),
  ADD COLUMN "changesNote" VARCHAR(1000),
  ADD COLUMN "changesRequestedAt" TIMESTAMP(3),
  ADD COLUMN "withdrawnAt" TIMESTAMP(3),
  ALTER COLUMN "registrationNo" DROP NOT NULL,
  ALTER COLUMN "council" DROP NOT NULL,
  ALTER COLUMN "registrationValidTill" DROP NOT NULL,
  ALTER COLUMN "documents" SET DEFAULT '[]';
-- Every row so far came from the farmer app and was submitted when it was created.
UPDATE "vet_applications" SET "submittedAt" = "createdAt" WHERE "submittedAt" IS NULL;
-- New rows always say where they come from.
ALTER TABLE "vet_applications" ALTER COLUMN "source" DROP DEFAULT;

ALTER TABLE "vet_applications" DROP CONSTRAINT "vet_applications_decision_check";
ALTER TABLE "vet_applications" ADD CONSTRAINT "vet_applications_decision_check"
  CHECK (("status" IN ('APPROVED', 'REJECTED')) = ("decidedAt" IS NOT NULL)
         AND ("status" <> 'REJECTED' OR "rejectReason" IS NOT NULL));
-- Only a DRAFT (or a draft that was discarded) may be incomplete.
ALTER TABLE "vet_applications" ADD CONSTRAINT "vet_applications_complete_check"
  CHECK ("status" IN ('DRAFT', 'WITHDRAWN')
         OR ("registrationNo" IS NOT NULL AND "council" IS NOT NULL
             AND "registrationValidTill" IS NOT NULL AND "submittedAt" IS NOT NULL));
-- A VET app application accepted the declarations before it left DRAFT.
ALTER TABLE "vet_applications" ADD CONSTRAINT "vet_applications_declarations_check"
  CHECK (("declarationsVersion" IS NULL) = ("declarationsAcceptedAt" IS NULL)
         AND ("source" <> 'VET_APP' OR "status" IN ('DRAFT', 'WITHDRAWN')
              OR "declarationsAcceptedAt" IS NOT NULL));
ALTER TABLE "vet_applications" ADD CONSTRAINT "vet_applications_review_check"
  CHECK (("reviewerId" IS NULL) = ("claimedAt" IS NULL)
         AND ("status" <> 'UNDER_REVIEW' OR "reviewerId" IS NOT NULL)
         AND ("status" <> 'NEEDS_CHANGES'
              OR ("changesNote" IS NOT NULL AND "changesRequestedAt" IS NOT NULL))
         AND (("status" = 'WITHDRAWN') = ("withdrawnAt" IS NOT NULL))
         AND ("currentStep" IS NULL OR "currentStep" BETWEEN 1 AND 20));

-- ── Vets ──
ALTER TABLE "vets"
  ADD COLUMN "linkedUserType" VARCHAR(16),
  ADD COLUMN "accountHold" VARCHAR(20),
  ADD COLUMN "onboardedVia" "VetOnboardedVia" NOT NULL DEFAULT 'ADMIN',
  ADD COLUMN "appAccessSuspendedAt" TIMESTAMP(3),
  ADD COLUMN "appAccessSuspendedBy" UUID,
  ADD COLUMN "registrationReminderStage" SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN "renewalValidTill" DATE,
  ADD COLUMN "renewalDocumentId" UUID,
  ADD COLUMN "renewalRequestedAt" TIMESTAMP(3);
-- Every vet linked so far is an INTERNAL web-panel account (D-63); approved applicants are SELF.
UPDATE "vets" SET "linkedUserType" = 'INTERNAL' WHERE "userId" IS NOT NULL;
UPDATE "vets" v SET "onboardedVia" = 'SELF'
  FROM "vet_applications" a WHERE a."vetId" = v."id";

ALTER TABLE "vets" ADD CONSTRAINT "vets_linked_user_check"
  CHECK (("userId" IS NULL) = ("linkedUserType" IS NULL)
         AND ("linkedUserType" IS NULL OR "linkedUserType" IN ('VET', 'INTERNAL')));
-- The linked account is not ACTIVE in auth (user.status_changed.v1): hidden from farmers.
ALTER TABLE "vets" ADD CONSTRAINT "vets_account_hold_check"
  CHECK ("accountHold" IS NULL
         OR "accountHold" IN ('PENDING_DELETION', 'SUSPENDED', 'DEACTIVATED'));
ALTER TABLE "vets" ADD CONSTRAINT "vets_app_access_check"
  CHECK (("appAccessSuspendedAt" IS NULL) = ("appAccessSuspendedBy" IS NULL));
ALTER TABLE "vets" ADD CONSTRAINT "vets_reminder_stage_check"
  CHECK ("registrationReminderStage" BETWEEN 0 AND 3);
ALTER TABLE "vets" ADD CONSTRAINT "vets_renewal_check"
  CHECK ((("renewalValidTill" IS NULL) = ("renewalDocumentId" IS NULL))
         AND (("renewalValidTill" IS NULL) = ("renewalRequestedAt" IS NULL)));

-- ── Invites ──
CREATE TABLE "vet_invites" (
    "id" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "phone" VARCHAR(20) NOT NULL,
    "status" "VetInviteStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "sentCount" INTEGER NOT NULL DEFAULT 1,
    "lastSentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "acceptedBy" UUID,
    "acceptedAt" TIMESTAMP(3),
    "revokedBy" UUID,
    "revokedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_invites_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "vet_invites_vetId_createdAt_idx" ON "vet_invites"("vetId", "createdAt");
CREATE INDEX "vet_invites_status_expiresAt_idx" ON "vet_invites"("status", "expiresAt");
-- One live invite per phone and per vet (a new one expires or revokes the old one first).
CREATE UNIQUE INDEX "vet_invites_one_pending_per_phone_key"
  ON "vet_invites" ("phone") WHERE "status" = 'PENDING';
CREATE UNIQUE INDEX "vet_invites_one_pending_per_vet_key"
  ON "vet_invites" ("vetId") WHERE "status" = 'PENDING';
ALTER TABLE "vet_invites" ADD CONSTRAINT "vet_invites_shape_check"
  CHECK ("sentCount" BETWEEN 1 AND 50
         AND (("status" = 'ACCEPTED') = ("acceptedAt" IS NOT NULL))
         AND (("acceptedAt" IS NULL) = ("acceptedBy" IS NULL))
         AND (("status" = 'REVOKED') = ("revokedAt" IS NOT NULL))
         AND (("revokedAt" IS NULL) = ("revokedBy" IS NULL)));
CREATE TRIGGER "vet_invites_transition"
  BEFORE UPDATE ON "vet_invites"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('vet_invite');

-- ── State machines (generated: transitions:sql vet_application vet_invite) ──
SET vet.allow_transition_edit = 'on';
INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES
  ('vet_application', 'DRAFT', 'SUBMITTED', NULL),
  ('vet_application', 'DRAFT', 'WITHDRAWN', NULL),
  ('vet_application', 'SUBMITTED', 'UNDER_REVIEW', NULL),
  ('vet_application', 'SUBMITTED', 'NEEDS_CHANGES', NULL),
  ('vet_application', 'SUBMITTED', 'APPROVED', NULL),
  ('vet_application', 'SUBMITTED', 'REJECTED', NULL),
  ('vet_application', 'SUBMITTED', 'WITHDRAWN', NULL),
  ('vet_application', 'UNDER_REVIEW', 'NEEDS_CHANGES', NULL),
  ('vet_application', 'UNDER_REVIEW', 'APPROVED', NULL),
  ('vet_application', 'UNDER_REVIEW', 'REJECTED', NULL),
  ('vet_application', 'UNDER_REVIEW', 'WITHDRAWN', NULL),
  ('vet_application', 'NEEDS_CHANGES', 'SUBMITTED', NULL),
  ('vet_application', 'NEEDS_CHANGES', 'REJECTED', NULL),
  ('vet_application', 'NEEDS_CHANGES', 'WITHDRAWN', NULL),
  ('vet_invite', 'PENDING', 'ACCEPTED', NULL),
  ('vet_invite', 'PENDING', 'REVOKED', NULL),
  ('vet_invite', 'PENDING', 'EXPIRED', 'EXPIRY')
ON CONFLICT ("entity", "fromStatus", "toStatus") DO NOTHING;
RESET vet.allow_transition_edit;
