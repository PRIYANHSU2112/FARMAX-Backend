-- D-71 wallet-service referrals (Refer & Earn).
-- CreateEnum
CREATE TYPE "ReferralCodeStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "ReferralStatus" AS ENUM ('ATTACHED', 'ON_HOLD', 'REWARDED', 'REVERSED', 'EXPIRED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ReferralFlag" AS ENUM ('SAME_DEVICE', 'SAME_GSTIN', 'SAME_PAN', 'MONTHLY_CAP');

-- CreateTable
CREATE TABLE "referral_codes" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "code" VARCHAR(24) NOT NULL,
    "status" "ReferralCodeStatus" NOT NULL DEFAULT 'ACTIVE',
    "disabledReason" VARCHAR(300),
    "disabledBy" UUID,
    "disabledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referrals" (
    "id" UUID NOT NULL,
    "referrerUserId" UUID NOT NULL,
    "refereeUserId" UUID NOT NULL,
    "refereePhoneHash" CHAR(64) NOT NULL,
    "phoneHashKid" SMALLINT NOT NULL,
    "codeId" UUID NOT NULL,
    "status" "ReferralStatus" NOT NULL DEFAULT 'ATTACHED',
    "flags" "ReferralFlag"[],
    "refereeMasked" VARCHAR(60) NOT NULL,
    "claimKey" VARCHAR(80) NOT NULL,
    "claimHash" CHAR(64) NOT NULL,
    "claimedAt" TIMESTAMP(3) NOT NULL,
    "qualifyBy" TIMESTAMP(3) NOT NULL,
    "qualifyingOrderId" UUID,
    "rewardPoints" BIGINT,
    "rewardValuePaise" BIGINT,
    "rewardedAt" TIMESTAMP(3),
    "matureAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decisionReason" VARCHAR(300),
    "decidedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referrals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "referral_codes_userId_key" ON "referral_codes"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "referral_codes_code_key" ON "referral_codes"("code");

-- CreateIndex
CREATE UNIQUE INDEX "referrals_refereeUserId_key" ON "referrals"("refereeUserId");

-- CreateIndex
CREATE INDEX "referrals_referrerUserId_status_createdAt_id_idx" ON "referrals"("referrerUserId", "status", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "referrals_refereePhoneHash_idx" ON "referrals"("refereePhoneHash");

-- CreateIndex
CREATE INDEX "referrals_status_qualifyBy_idx" ON "referrals"("status", "qualifyBy");

-- CreateIndex
CREATE INDEX "referrals_status_createdAt_id_idx" ON "referrals"("status", "createdAt" DESC, "id" DESC);

-- ── D-71 guards ──
ALTER TABLE "referrals" ALTER COLUMN "flags" SET DEFAULT ARRAY[]::"ReferralFlag"[];
ALTER TABLE "referrals" ALTER COLUMN "flags" SET NOT NULL;
ALTER TABLE "referral_codes" ADD CONSTRAINT "referral_codes_code_chk" CHECK ("code" ~ '^FARMX-[A-Z]{1,10}-[0-9]{3,5}$');
ALTER TABLE "referrals" ADD CONSTRAINT "referrals_rules_chk" CHECK (
  "referrerUserId" <> "refereeUserId"
  AND "refereePhoneHash" ~ '^[0-9a-f]{64}$'
  AND ("status" NOT IN ('REWARDED', 'REVERSED') OR (
    "qualifyingOrderId" IS NOT NULL AND "rewardPoints" > 0 AND "rewardValuePaise" >= 0
    AND "rewardedAt" IS NOT NULL AND "matureAt" IS NOT NULL
  ))
);

-- Referral status machine (REFERRAL_TRANSITIONS in referrals.rules.ts; a unit test keeps them equal).
CREATE FUNCTION "referral_transition_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = OLD."status" THEN RETURN NEW; END IF;
  IF (OLD."status"::text || '>' || NEW."status"::text) NOT IN (
    'ATTACHED>REWARDED', 'ATTACHED>ON_HOLD', 'ATTACHED>EXPIRED', 'ATTACHED>REJECTED', 'ATTACHED>CANCELLED',
    'ON_HOLD>REWARDED', 'ON_HOLD>REJECTED', 'ON_HOLD>CANCELLED',
    'REWARDED>REVERSED'
  ) THEN
    RAISE EXCEPTION 'referral %: % → % is not allowed', OLD."id", OLD."status", NEW."status";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "referrals_transition" BEFORE UPDATE ON "referrals"
  FOR EACH ROW EXECUTE FUNCTION "referral_transition_guard"();
CREATE TRIGGER "referrals_no_delete" BEFORE DELETE ON "referrals"
  FOR EACH ROW EXECUTE FUNCTION "forbid_audit_mutation"();
CREATE TRIGGER "referral_codes_no_delete" BEFORE DELETE ON "referral_codes"
  FOR EACH ROW EXECUTE FUNCTION "forbid_audit_mutation"();

-- Rules (validated on read). Values marked TBC in the D-71 plan are business inputs; enabling
-- is refused while referralMinOrderPaise = 0, and referral stays OFF until M6 (D4).
INSERT INTO "wallet_settings" ("key", "value") VALUES
  ('referralEnabled', 'false'),
  ('referralRewardPoints', '2000'),
  ('referralMinOrderPaise', '0'),
  ('referralClaimWindowDays', '30'),
  ('referralQualifyWindowDays', '90'),
  ('referralMonthlyCap', '10'),
  ('referralShareText', '"Join FarmX with my farm code {code}: {url}"');
