-- D-63 vet-service, phase 1: audit trail, state-machine table, Idempotency-Key store,
-- sheds -> flocks -> bird-count ledger (append-only) + daily egg log.
-- Local (5433) only until the user applies it to Neon.

-- CreateEnum
CREATE TYPE "VetActorType" AS ENUM ('FARMER', 'VET', 'STAFF', 'SYSTEM');

-- CreateEnum
CREATE TYPE "ShedHousing" AS ENUM ('CAGE', 'DEEP_LITTER', 'SLATTED', 'OTHER');

-- CreateEnum
CREATE TYPE "ShedStatus" AS ENUM ('ACTIVE', 'INACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "BirdType" AS ENUM ('LAYER', 'BROILER', 'BREEDER', 'PULLET', 'COCKEREL');

-- CreateEnum
CREATE TYPE "FlockStatus" AS ENUM ('ACTIVE', 'DEPLETED', 'SOLD', 'CLOSED');

-- CreateEnum
CREATE TYPE "FlockAdjustmentType" AS ENUM ('MORTALITY', 'CULL', 'SALE', 'TRANSFER_IN', 'TRANSFER_OUT', 'CORRECTION');

-- CreateEnum
CREATE TYPE "AdjustmentSource" AS ENUM ('FARMER', 'VET', 'ADMIN');

-- CreateTable
CREATE TABLE "vet_audit_logs" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "actorType" "VetActorType" NOT NULL,
    "action" VARCHAR(60) NOT NULL,
    "targetType" VARCHAR(30) NOT NULL,
    "targetId" UUID NOT NULL,
    "farmId" UUID,
    "before" JSONB,
    "after" JSONB,
    "reason" VARCHAR(500),
    "requestId" VARCHAR(64),
    "ip" VARCHAR(45),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_state_transitions" (
    "entity" VARCHAR(40) NOT NULL,
    "fromStatus" VARCHAR(40) NOT NULL,
    "toStatus" VARCHAR(40) NOT NULL,
    "systemOnly" VARCHAR(40),

    CONSTRAINT "vet_state_transitions_pkey" PRIMARY KEY ("entity","fromStatus","toStatus")
);

-- CreateTable
CREATE TABLE "vet_idempotency" (
    "userId" UUID NOT NULL,
    "routeId" VARCHAR(80) NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "status" SMALLINT NOT NULL DEFAULT 0,
    "response" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_idempotency_pkey" PRIMARY KEY ("userId","routeId","key")
);

-- CreateTable
CREATE TABLE "vet_sheds" (
    "id" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "housing" "ShedHousing" NOT NULL DEFAULT 'OTHER',
    "capacity" INTEGER,
    "status" "ShedStatus" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_sheds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_flocks" (
    "id" UUID NOT NULL,
    "shedId" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "birdType" "BirdType" NOT NULL,
    "breed" VARCHAR(60),
    "placedOn" DATE NOT NULL,
    "ageAtPlacementDays" SMALLINT NOT NULL DEFAULT 0,
    "initialStrength" INTEGER NOT NULL,
    "currentCount" INTEGER NOT NULL,
    "avgWeightKg" DECIMAL(6,3),
    "weighedOn" DATE,
    "status" "FlockStatus" NOT NULL DEFAULT 'ACTIVE',
    "closedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_flocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_flock_adjustments" (
    "id" UUID NOT NULL,
    "flockId" UUID NOT NULL,
    "effectiveDate" DATE NOT NULL,
    "type" "FlockAdjustmentType" NOT NULL,
    "delta" INTEGER NOT NULL,
    "correctsType" "FlockAdjustmentType",
    "correctsAdjustmentId" UUID,
    "reason" VARCHAR(500),
    "source" "AdjustmentSource" NOT NULL,
    "actorUserId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_flock_adjustments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_flock_production_logs" (
    "flockId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "eggsCollected" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_flock_production_logs_pkey" PRIMARY KEY ("flockId","date")
);

-- CreateIndex
CREATE INDEX "vet_audit_logs_targetType_targetId_at_idx" ON "vet_audit_logs"("targetType", "targetId", "at");

-- CreateIndex
CREATE INDEX "vet_audit_logs_actorUserId_at_idx" ON "vet_audit_logs"("actorUserId", "at");

-- CreateIndex
CREATE INDEX "vet_audit_logs_farmId_at_idx" ON "vet_audit_logs"("farmId", "at");

-- CreateIndex
CREATE INDEX "vet_audit_logs_at_idx" ON "vet_audit_logs"("at");

-- CreateIndex
CREATE INDEX "vet_idempotency_createdAt_idx" ON "vet_idempotency"("createdAt");

-- CreateIndex
CREATE INDEX "vet_sheds_farmId_status_idx" ON "vet_sheds"("farmId", "status");

-- CreateIndex
CREATE INDEX "vet_flocks_farmId_status_idx" ON "vet_flocks"("farmId", "status");

-- CreateIndex
CREATE INDEX "vet_flocks_shedId_idx" ON "vet_flocks"("shedId");

-- CreateIndex
CREATE INDEX "vet_flock_adjustments_flockId_effectiveDate_idx" ON "vet_flock_adjustments"("flockId", "effectiveDate");

-- AddForeignKey
ALTER TABLE "vet_flocks" ADD CONSTRAINT "vet_flocks_shedId_fkey" FOREIGN KEY ("shedId") REFERENCES "vet_sheds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vet_flock_adjustments" ADD CONSTRAINT "vet_flock_adjustments_flockId_fkey" FOREIGN KEY ("flockId") REFERENCES "vet_flocks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vet_flock_production_logs" ADD CONSTRAINT "vet_flock_production_logs_flockId_fkey" FOREIGN KEY ("flockId") REFERENCES "vet_flocks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ─────────────────────────────────────────────────────────────────────────────
-- Raw SQL (not expressible in the Prisma schema)
-- ─────────────────────────────────────────────────────────────────────────────

-- Partial uniques
-- Shed names are unique per farm among sheds that are not archived (case-insensitive).
CREATE UNIQUE INDEX "vet_sheds_farm_name_live_key"
  ON "vet_sheds" ("farmId", lower("name")) WHERE "status" <> 'ARCHIVED';
-- One live flock per shed.
CREATE UNIQUE INDEX "vet_flocks_one_active_per_shed_key"
  ON "vet_flocks" ("shedId") WHERE "status" = 'ACTIVE';
-- One MORTALITY entry per flock per day (a second one must be a CORRECTION).
CREATE UNIQUE INDEX "vet_flock_adjustments_mortality_day_key"
  ON "vet_flock_adjustments" ("flockId", "effectiveDate") WHERE "type" = 'MORTALITY';

-- Row-shape CHECKs (status CHANGES are guarded by vet_guard_transition below)
ALTER TABLE "vet_sheds" ADD CONSTRAINT "vet_sheds_capacity_check"
  CHECK ("capacity" IS NULL OR "capacity" > 0);
ALTER TABLE "vet_sheds" ADD CONSTRAINT "vet_sheds_name_check"
  CHECK (length(btrim("name")) > 0);
ALTER TABLE "vet_flocks" ADD CONSTRAINT "vet_flocks_count_check"
  CHECK ("initialStrength" > 0 AND "currentCount" >= 0);
ALTER TABLE "vet_flocks" ADD CONSTRAINT "vet_flocks_age_check"
  CHECK ("ageAtPlacementDays" >= 0);
ALTER TABLE "vet_flocks" ADD CONSTRAINT "vet_flocks_weight_check"
  CHECK ("avgWeightKg" IS NULL OR "avgWeightKg" > 0);
ALTER TABLE "vet_flocks" ADD CONSTRAINT "vet_flocks_closed_check"
  CHECK (("status" = 'ACTIVE') = ("closedAt" IS NULL));
ALTER TABLE "vet_flock_adjustments" ADD CONSTRAINT "vet_flock_adjustments_delta_check"
  CHECK (
    ("type" = 'MORTALITY' AND "delta" <= 0)
    OR ("type" IN ('CULL', 'SALE', 'TRANSFER_OUT') AND "delta" < 0)
    OR ("type" = 'TRANSFER_IN' AND "delta" > 0)
    OR ("type" = 'CORRECTION' AND "delta" <> 0)
  );
ALTER TABLE "vet_flock_adjustments" ADD CONSTRAINT "vet_flock_adjustments_correction_check"
  CHECK (
    (("type" = 'CORRECTION') = ("correctsType" IS NOT NULL))
    AND ("correctsType" IS NULL OR "correctsType" <> 'CORRECTION')
    AND ("type" <> 'CORRECTION' OR "reason" IS NOT NULL)
    AND ("type" = 'CORRECTION' OR "correctsAdjustmentId" IS NULL)
  );
ALTER TABLE "vet_flock_production_logs" ADD CONSTRAINT "vet_flock_production_logs_eggs_check"
  CHECK ("eggsCollected" >= 0);
ALTER TABLE "vet_idempotency" ADD CONSTRAINT "vet_idempotency_status_check"
  CHECK ("status" >= 0);

-- Append-only tables
CREATE OR REPLACE FUNCTION vet_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

CREATE TRIGGER "vet_audit_logs_append_only"
  BEFORE UPDATE OR DELETE ON "vet_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();
CREATE TRIGGER "vet_flock_adjustments_append_only"
  BEFORE UPDATE OR DELETE ON "vet_flock_adjustments"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();

-- Flocks: farmId must equal the shed's farm; initialStrength is fixed after the insert.
CREATE OR REPLACE FUNCTION vet_flocks_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  shed_farm uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW."initialStrength" IS DISTINCT FROM OLD."initialStrength" THEN
    RAISE EXCEPTION 'vet_flocks.initialStrength is immutable';
  END IF;
  IF TG_OP = 'INSERT'
     OR NEW."shedId" IS DISTINCT FROM OLD."shedId"
     OR NEW."farmId" IS DISTINCT FROM OLD."farmId" THEN
    SELECT "farmId" INTO shed_farm FROM "vet_sheds" WHERE "id" = NEW."shedId";
    IF shed_farm IS DISTINCT FROM NEW."farmId" THEN
      RAISE EXCEPTION 'vet_flocks.farmId must equal the farm of its shed';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "vet_flocks_guard"
  BEFORE INSERT OR UPDATE ON "vet_flocks"
  FOR EACH ROW EXECUTE FUNCTION vet_flocks_guard();

-- Ledger entries: only on an ACTIVE flock, dated placedOn ≤ effectiveDate ≤ today (IST).
-- (Defence in depth: the service checks the same, under the flock row lock.)
CREATE OR REPLACE FUNCTION vet_flock_adjustments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  f_status text;
  f_placed date;
BEGIN
  SELECT "status"::text, "placedOn" INTO f_status, f_placed
    FROM "vet_flocks" WHERE "id" = NEW."flockId";
  IF f_status IS DISTINCT FROM 'ACTIVE' THEN
    RAISE EXCEPTION 'flock % is not active', NEW."flockId";
  END IF;
  IF NEW."effectiveDate" < f_placed
     OR NEW."effectiveDate" > (now() AT TIME ZONE 'Asia/Kolkata')::date THEN
    RAISE EXCEPTION 'effectiveDate % is outside placedOn..today (IST)', NEW."effectiveDate";
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "vet_flock_adjustments_guard"
  BEFORE INSERT ON "vet_flock_adjustments"
  FOR EACH ROW EXECUTE FUNCTION vet_flock_adjustments_guard();

-- State machines: every status change must be an edge of vet_state_transitions.
-- No-op updates (status unchanged: pdfKey, version, notes …) return at once.
CREATE OR REPLACE FUNCTION vet_guard_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."status" IS NOT DISTINCT FROM NEW."status" THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "vet_state_transitions"
    WHERE "entity" = TG_ARGV[0]
      AND "fromStatus" = OLD."status"::text
      AND "toStatus" = NEW."status"::text
  ) THEN
    RAISE EXCEPTION 'illegal % status change % -> %', TG_ARGV[0], OLD."status", NEW."status";
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER "vet_sheds_transition"
  BEFORE UPDATE ON "vet_sheds"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('shed');
CREATE TRIGGER "vet_flocks_transition"
  BEFORE UPDATE ON "vet_flocks"
  FOR EACH ROW EXECUTE FUNCTION vet_guard_transition('flock');

-- vet_state_transitions is read-only for the app: only a migration that sets
-- `vet.allow_transition_edit = on` may write it.
CREATE OR REPLACE FUNCTION vet_state_transitions_read_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('vet.allow_transition_edit', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'vet_state_transitions is read-only (changed by migrations only)';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;

CREATE TRIGGER "vet_state_transitions_read_only"
  BEFORE INSERT OR UPDATE OR DELETE ON "vet_state_transitions"
  FOR EACH ROW EXECUTE FUNCTION vet_state_transitions_read_only();
CREATE TRIGGER "vet_state_transitions_no_truncate"
  BEFORE TRUNCATE ON "vet_state_transitions"
  FOR EACH STATEMENT EXECUTE FUNCTION vet_state_transitions_read_only();

-- Seed (generated: pnpm --filter @farmx/vet-service transitions:sql)
SET vet.allow_transition_edit = 'on';
INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES
  ('shed', 'ACTIVE', 'INACTIVE', NULL),
  ('shed', 'INACTIVE', 'ACTIVE', NULL),
  ('shed', 'ACTIVE', 'ARCHIVED', NULL),
  ('shed', 'INACTIVE', 'ARCHIVED', NULL),
  ('flock', 'ACTIVE', 'DEPLETED', NULL),
  ('flock', 'ACTIVE', 'SOLD', NULL),
  ('flock', 'ACTIVE', 'CLOSED', NULL);
RESET vet.allow_transition_edit;
