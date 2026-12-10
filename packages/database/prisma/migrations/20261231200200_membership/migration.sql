-- D-71 wallet-service membership (tiers on rolling 12-month delivered spend, owner level).
-- CreateEnum
CREATE TYPE "MembershipProgramStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'DISCARDED');

-- CreateEnum
CREATE TYPE "MembershipBenefitType" AS ENUM ('PRICE_DISCOUNT_PCT', 'FREE_FREIGHT', 'FREE_TELE_CONSULT', 'LAB_CREDIT', 'CLEARANCE_EARLY_ACCESS', 'PRIORITY_FULFILMENT');

-- CreateEnum
CREATE TYPE "MembershipBenefitPeriod" AS ENUM ('NONE', 'QUARTER', 'TIER_YEAR');

-- CreateEnum
CREATE TYPE "MembershipStatus" AS ENUM ('ACTIVE', 'GRACE', 'CLOSED');

-- CreateEnum
CREATE TYPE "MembershipChangeKind" AS ENUM ('JOINED', 'UPGRADED', 'RENEWED', 'GRACE_STARTED', 'DOWNGRADED', 'CLOSED');

-- CreateEnum
CREATE TYPE "MembershipFactSource" AS ENUM ('EVENT', 'BACKFILL');

-- CreateEnum
CREATE TYPE "MembershipRunKind" AS ENUM ('BACKFILL', 'VERSION_SWITCH');

-- CreateEnum
CREATE TYPE "MembershipRunStatus" AS ENUM ('RUNNING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "membership_program_versions" (
    "id" UUID NOT NULL,
    "versionNo" INTEGER NOT NULL,
    "status" "MembershipProgramStatus" NOT NULL DEFAULT 'DRAFT',
    "effectiveFrom" TIMESTAMP(3),
    "validityMonths" SMALLINT NOT NULL DEFAULT 12,
    "graceDays" SMALLINT NOT NULL,
    "lapseNoticeDays" SMALLINT NOT NULL DEFAULT 7,
    "note" VARCHAR(300),
    "createdBy" UUID NOT NULL,
    "updatedBy" UUID NOT NULL,
    "publishedBy" UUID,
    "publishedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_program_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_tiers" (
    "id" UUID NOT NULL,
    "versionId" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(40) NOT NULL,
    "rank" SMALLINT NOT NULL,
    "thresholdPaise" BIGINT NOT NULL,

    CONSTRAINT "membership_tiers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_benefits" (
    "id" UUID NOT NULL,
    "tierId" UUID NOT NULL,
    "type" "MembershipBenefitType" NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "lapseLabel" VARCHAR(120),
    "percentBp" INTEGER,
    "amountPaise" BIGINT,
    "quantity" INTEGER,
    "period" "MembershipBenefitPeriod" NOT NULL DEFAULT 'NONE',
    "minOrderPaise" BIGINT,
    "hoursEarly" INTEGER,
    "sortOrder" SMALLINT NOT NULL,

    CONSTRAINT "membership_benefits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_accounts" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tierCode" VARCHAR(20) NOT NULL,
    "status" "MembershipStatus" NOT NULL DEFAULT 'ACTIVE',
    "tierSince" TIMESTAMP(3) NOT NULL,
    "validUntil" TIMESTAMP(3),
    "graceUntil" TIMESTAMP(3),
    "lapseNoticeFor" TIMESTAMP(3),
    "remindFor" TIMESTAMP(3),
    "remindAt" TIMESTAMP(3),
    "remindSentAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_tier_changes" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" "MembershipChangeKind" NOT NULL,
    "fromCode" VARCHAR(20),
    "toCode" VARCHAR(20) NOT NULL,
    "rollingSpendPaise" BIGINT NOT NULL,
    "programVersionId" UUID NOT NULL,
    "validUntil" TIMESTAMP(3),
    "silent" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" VARCHAR(80) NOT NULL,
    "actorId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_tier_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "membership_order_facts" (
    "orderId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "orderNo" VARCHAR(30) NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL,
    "deliveredAt" TIMESTAMP(3) NOT NULL,
    "netPaidPaise" BIGINT NOT NULL,
    "refundedAtDeliveryPaise" BIGINT NOT NULL,
    "settlesAt" TIMESTAMP(3) NOT NULL,
    "source" "MembershipFactSource" NOT NULL,
    "evaluatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_order_facts_pkey" PRIMARY KEY ("orderId")
);

-- CreateTable
CREATE TABLE "membership_order_refunds" (
    "refundId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "processedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_order_refunds_pkey" PRIMARY KEY ("refundId")
);

-- CreateTable
CREATE TABLE "membership_runs" (
    "id" UUID NOT NULL,
    "kind" "MembershipRunKind" NOT NULL,
    "status" "MembershipRunStatus" NOT NULL DEFAULT 'RUNNING',
    "scope" VARCHAR(40) NOT NULL,
    "cursor" VARCHAR(200),
    "processed" INTEGER NOT NULL DEFAULT 0,
    "startedBy" UUID,
    "error" VARCHAR(500),
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "membership_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "membership_program_versions_versionNo_key" ON "membership_program_versions"("versionNo");

-- CreateIndex
CREATE INDEX "membership_program_versions_status_effectiveFrom_idx" ON "membership_program_versions"("status", "effectiveFrom" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "membership_tiers_versionId_code_key" ON "membership_tiers"("versionId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "membership_tiers_versionId_rank_key" ON "membership_tiers"("versionId", "rank");

-- CreateIndex
CREATE UNIQUE INDEX "membership_benefits_tierId_type_key" ON "membership_benefits"("tierId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "membership_accounts_userId_key" ON "membership_accounts"("userId");

-- CreateIndex
CREATE INDEX "membership_accounts_status_validUntil_idx" ON "membership_accounts"("status", "validUntil");

-- CreateIndex
CREATE INDEX "membership_accounts_status_graceUntil_idx" ON "membership_accounts"("status", "graceUntil");

-- CreateIndex
CREATE INDEX "membership_accounts_tierCode_status_idx" ON "membership_accounts"("tierCode", "status");

-- CreateIndex
CREATE UNIQUE INDEX "membership_tier_changes_idempotencyKey_key" ON "membership_tier_changes"("idempotencyKey");

-- CreateIndex
CREATE INDEX "membership_tier_changes_userId_createdAt_id_idx" ON "membership_tier_changes"("userId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "membership_order_facts_userId_deliveredAt_idx" ON "membership_order_facts"("userId", "deliveredAt");

-- CreateIndex
CREATE INDEX "membership_order_refunds_orderId_idx" ON "membership_order_refunds"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "membership_runs_kind_scope_key" ON "membership_runs"("kind", "scope");

-- AddForeignKey
ALTER TABLE "membership_tiers" ADD CONSTRAINT "membership_tiers_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "membership_program_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "membership_benefits" ADD CONSTRAINT "membership_benefits_tierId_fkey" FOREIGN KEY ("tierId") REFERENCES "membership_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── D-71 guards (raw SQL; Prisma does not model these) ──

-- One DRAFT program version at a time.
CREATE UNIQUE INDEX "membership_program_versions_one_draft" ON "membership_program_versions" ((true)) WHERE "status" = 'DRAFT';

ALTER TABLE "membership_program_versions" ADD CONSTRAINT "membership_program_versions_rules_chk" CHECK (
  "validityMonths" BETWEEN 1 AND 36 AND "graceDays" BETWEEN 0 AND 365 AND "lapseNoticeDays" BETWEEN 1 AND 60
);
-- Published = complete, and the publisher is neither the creator nor the last editor (maker ≠ checker).
ALTER TABLE "membership_program_versions" ADD CONSTRAINT "membership_program_versions_publish_chk" CHECK (
  "status" <> 'PUBLISHED' OR (
    "effectiveFrom" IS NOT NULL AND "publishedBy" IS NOT NULL AND "publishedAt" IS NOT NULL
    AND "publishedBy" <> "createdBy" AND "publishedBy" <> "updatedBy"
  )
);
ALTER TABLE "membership_tiers" ADD CONSTRAINT "membership_tiers_rules_chk" CHECK (
  "code" ~ '^[A-Z][A-Z0-9_]{1,19}$' AND "rank" BETWEEN 0 AND 20
  AND (("rank" = 0 AND "thresholdPaise" = 0) OR ("rank" > 0 AND "thresholdPaise" > 0))
);
ALTER TABLE "membership_benefits" ADD CONSTRAINT "membership_benefits_type_chk" CHECK (
  ("type" <> 'PRICE_DISCOUNT_PCT' OR ("percentBp" BETWEEN 1 AND 5000)) AND
  ("type" <> 'FREE_TELE_CONSULT' OR ("quantity" BETWEEN 1 AND 100 AND "period" <> 'NONE')) AND
  ("type" <> 'LAB_CREDIT' OR ("amountPaise" > 0 AND "period" <> 'NONE')) AND
  ("type" <> 'FREE_FREIGHT' OR "minOrderPaise" IS NULL OR "minOrderPaise" > 0) AND
  ("type" <> 'CLEARANCE_EARLY_ACCESS' OR ("hoursEarly" BETWEEN 1 AND 720))
);
ALTER TABLE "membership_order_facts" ADD CONSTRAINT "membership_order_facts_amounts_chk" CHECK (
  "netPaidPaise" >= 0 AND "refundedAtDeliveryPaise" >= 0 AND "settlesAt" >= "deliveredAt"
);
ALTER TABLE "membership_order_refunds" ADD CONSTRAINT "membership_order_refunds_amount_chk" CHECK ("amountPaise" > 0);
ALTER TABLE "membership_accounts" ADD CONSTRAINT "membership_accounts_dates_chk" CHECK (
  ("status" <> 'GRACE' OR ("graceUntil" IS NOT NULL AND "validUntil" IS NOT NULL))
);

-- Job scans.
CREATE INDEX "membership_order_facts_unevaluated_idx" ON "membership_order_facts" ("settlesAt") WHERE "evaluatedAt" IS NULL;
CREATE INDEX "membership_accounts_remind_due_idx" ON "membership_accounts" ("remindAt") WHERE "remindSentAt" IS NULL AND "remindAt" IS NOT NULL;

-- A PUBLISHED / DISCARDED version, and the tiers + benefits of any non-DRAFT version, never change.
CREATE FUNCTION "membership_program_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status "MembershipProgramStatus";
BEGIN
  IF TG_TABLE_NAME = 'membership_program_versions' THEN
    IF TG_OP = 'DELETE' OR OLD."status" <> 'DRAFT' THEN
      RAISE EXCEPTION 'membership program version % is %: immutable', OLD."id", OLD."status";
    END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'membership_tiers' THEN
    SELECT "status" INTO v_status FROM "membership_program_versions"
      WHERE "id" = COALESCE(NEW."versionId", OLD."versionId");
  ELSE
    SELECT v."status" INTO v_status FROM "membership_tiers" t
      JOIN "membership_program_versions" v ON v."id" = t."versionId"
      WHERE t."id" = COALESCE(NEW."tierId", OLD."tierId");
  END IF;
  IF v_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'membership tiers/benefits of a % version are immutable', v_status;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER "membership_program_versions_guard" BEFORE UPDATE OR DELETE ON "membership_program_versions"
  FOR EACH ROW EXECUTE FUNCTION "membership_program_guard"();
CREATE TRIGGER "membership_tiers_guard" BEFORE INSERT OR UPDATE OR DELETE ON "membership_tiers"
  FOR EACH ROW EXECUTE FUNCTION "membership_program_guard"();
CREATE TRIGGER "membership_benefits_guard" BEFORE INSERT OR UPDATE OR DELETE ON "membership_benefits"
  FOR EACH ROW EXECUTE FUNCTION "membership_program_guard"();

-- Account status machine (MEMBERSHIP_TRANSITIONS in membership.rules.ts; a unit test keeps them equal).
CREATE FUNCTION "membership_account_transition_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = OLD."status" THEN RETURN NEW; END IF;
  IF (OLD."status"::text || '>' || NEW."status"::text) NOT IN (
    'ACTIVE>GRACE', 'GRACE>ACTIVE', 'ACTIVE>CLOSED', 'GRACE>CLOSED'
  ) THEN
    RAISE EXCEPTION 'membership account %: % → % is not allowed', OLD."id", OLD."status", NEW."status";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "membership_accounts_transition" BEFORE UPDATE ON "membership_accounts"
  FOR EACH ROW EXECUTE FUNCTION "membership_account_transition_guard"();
CREATE TRIGGER "membership_accounts_no_delete" BEFORE DELETE ON "membership_accounts"
  FOR EACH ROW EXECUTE FUNCTION "forbid_audit_mutation"();

-- History and refunds are append-only; a fact only ever gets its job marker.
CREATE TRIGGER "membership_tier_changes_append_only" BEFORE UPDATE OR DELETE ON "membership_tier_changes"
  FOR EACH ROW EXECUTE FUNCTION "forbid_audit_mutation"();
CREATE TRIGGER "membership_order_refunds_append_only" BEFORE UPDATE OR DELETE ON "membership_order_refunds"
  FOR EACH ROW EXECUTE FUNCTION "forbid_audit_mutation"();
CREATE FUNCTION "membership_fact_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'evaluatedAt') IS DISTINCT FROM (to_jsonb(OLD) - 'evaluatedAt') THEN
    RAISE EXCEPTION 'membership_order_facts are insert-once (only evaluatedAt may change)';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "membership_order_facts_guard" BEFORE UPDATE OR DELETE ON "membership_order_facts"
  FOR EACH ROW EXECUTE FUNCTION "membership_fact_guard"();

-- Rules (validated on read by the settings feature). Launch stays OFF until M6 (D4).
INSERT INTO "wallet_settings" ("key", "value") VALUES
  ('membershipLaunched', 'false'),
  ('membershipRemindDays', '3');
