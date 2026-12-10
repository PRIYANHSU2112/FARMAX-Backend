-- D-73 ads-service, Phase 1: advertisers, placements + rate cards, audit.

-- CreateEnum
CREATE TYPE "AdAdvertiserStatus" AS ENUM ('ACTIVE', 'SUSPENDED', 'CLOSED');

-- CreateEnum
CREATE TYPE "AdPlacementCode" AS ENUM ('P1_HOME_HERO', 'P2_CATEGORY_BANNER', 'P3_SPONSORED_PRODUCT', 'P4_FEED_CARD', 'P5_INTERSTITIAL', 'P6_CLEARANCE', 'P7_MESSAGING');

-- CreateEnum
CREATE TYPE "AdPlacementStatus" AS ENUM ('ACTIVE', 'PAUSED', 'LATER');

-- CreateEnum
CREATE TYPE "AdPlacementScope" AS ENUM ('MANDAL', 'CATEGORY');

-- CreateEnum
CREATE TYPE "AdRateCardStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'WITHDRAWN');


-- CreateTable
CREATE TABLE "ad_advertisers" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "legalName" VARCHAR(160) NOT NULL,
    "gstin" CHAR(15),
    "stateCode" CHAR(2) NOT NULL,
    "billingAddress" JSONB NOT NULL,
    "licences" JSONB NOT NULL DEFAULT '[]',
    "licenceValidUntil" DATE,
    "kycVerifiedAt" TIMESTAMP(3),
    "kycVerifiedBy" UUID,
    "brandIds" UUID[],
    "launchPartnerUntil" DATE,
    "brandKit" JSONB,
    "status" "AdAdvertiserStatus" NOT NULL DEFAULT 'ACTIVE',
    "statusReason" VARCHAR(500),
    "closedAt" TIMESTAMP(3),
    "createdBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_advertisers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_audit_log" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "action" VARCHAR(60) NOT NULL,
    "targetType" VARCHAR(30) NOT NULL,
    "targetId" VARCHAR(64) NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" VARCHAR(500),
    "ip" VARCHAR(45),
    "requestId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_placements" (
    "code" "AdPlacementCode" NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "scope" "AdPlacementScope" NOT NULL,
    "surfaces" TEXT[],
    "formats" TEXT[],
    "status" "AdPlacementStatus" NOT NULL,
    "statusReason" VARCHAR(300),
    "sortOrder" INTEGER NOT NULL,
    "updatedBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_placements_pkey" PRIMARY KEY ("code")
);

-- CreateTable
CREATE TABLE "ad_rate_cards" (
    "id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "status" "AdRateCardStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
    "effectiveFrom" DATE NOT NULL,
    "config" JSONB NOT NULL,
    "note" VARCHAR(500) NOT NULL,
    "proposedBy" UUID NOT NULL,
    "updatedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_rate_cards_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ad_advertisers_status_id_idx" ON "ad_advertisers"("status", "id");

-- CreateIndex
CREATE INDEX "ad_advertisers_licenceValidUntil_idx" ON "ad_advertisers"("licenceValidUntil");

-- CreateIndex
CREATE INDEX "ad_audit_log_targetType_targetId_createdAt_idx" ON "ad_audit_log"("targetType", "targetId", "createdAt");

-- CreateIndex
CREATE INDEX "ad_audit_log_createdAt_idx" ON "ad_audit_log"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ad_rate_cards_revision_key" ON "ad_rate_cards"("revision");

-- CreateIndex
CREATE INDEX "ad_rate_cards_status_effectiveFrom_idx" ON "ad_rate_cards"("status", "effectiveFrom");


-- ── Guards ──
ALTER TABLE "ad_advertisers" ADD CONSTRAINT "ad_advertisers_state_chk" CHECK ("stateCode" ~ '^[0-9]{2}$');
ALTER TABLE "ad_advertisers" ADD CONSTRAINT "ad_advertisers_gstin_chk"
  CHECK ("gstin" IS NULL OR ("gstin" ~ '^[0-9]{2}[A-Z0-9]{13}$' AND left("gstin", 2) = "stateCode"));
-- Segregation of duties: a rate card is never decided by the person who proposed or last edited it.
ALTER TABLE "ad_rate_cards" ADD CONSTRAINT "ad_rate_cards_sod_chk"
  CHECK ("decidedBy" IS NULL OR ("decidedBy" <> "proposedBy" AND "decidedBy" <> "updatedBy"));
ALTER TABLE "ad_rate_cards" ADD CONSTRAINT "ad_rate_cards_revision_chk" CHECK ("revision" > 0);

-- Audit is append-only (forbid_audit_mutation: 20261110000000_init).
CREATE TRIGGER "ad_audit_log_append_only" BEFORE UPDATE OR DELETE ON "ad_audit_log"
  FOR EACH ROW EXECUTE FUNCTION "forbid_audit_mutation"();
CREATE TRIGGER "ad_audit_log_no_truncate" BEFORE TRUNCATE ON "ad_audit_log"
  FOR EACH STATEMENT EXECUTE FUNCTION "forbid_audit_mutation"();

-- ── Reference data: the seven placements (Consolidated Requirements §16, guide rule 6) ──
INSERT INTO "ad_placements" ("code", "name", "description", "scope", "surfaces", "formats", "status", "sortOrder") VALUES
  ('P1_HOME_HERO', 'Home hero', 'Carousel at the top of the app and website home page.', 'MANDAL', '{APP,WEB}', '{STATIC,MOTION}', 'ACTIVE', 1),
  ('P2_CATEGORY_BANNER', 'Category top banner', 'Banner at the top of one category page.', 'CATEGORY', '{APP,WEB}', '{STATIC,MOTION}', 'ACTIVE', 2),
  ('P3_SPONSORED_PRODUCT', 'Sponsored product', 'Product card with a Sponsored tag in search and listings (1 in every 6 cards, at most 4).', 'CATEGORY', '{APP,WEB}', '{PRODUCT_CARD}', 'ACTIVE', 3),
  ('P4_FEED_CARD', 'News feed card', 'Card in the news and awareness feed.', 'MANDAL', '{APP}', '{STATIC,MOTION}', 'ACTIVE', 4),
  ('P5_INTERSTITIAL', 'App-open interstitial', 'Full screen when the app opens; skippable after 3 seconds.', 'MANDAL', '{APP}', '{STATIC,MOTION}', 'ACTIVE', 5),
  ('P6_CLEARANCE', 'Clearance zone feature', 'Feature in the clearance and deals zone; clearance offers only.', 'MANDAL', '{APP,WEB}', '{STATIC}', 'ACTIVE', 6),
  ('P7_MESSAGING', 'WhatsApp or push', 'Sponsored WhatsApp or push broadcast (later release R1.1).', 'MANDAL', '{MESSAGING}', '{STATIC,TEXT}', 'LATER', 7);

-- ── Launch rate card (revision 1): indicative base fares per slot-day for 100 farms, before GST.
-- Capacity per mandal per day (P2, P3: per mandal and category). Changes need a new card
-- approved by a Super Admin.
INSERT INTO "ad_rate_cards" ("id", "revision", "status", "effectiveFrom", "config", "note", "proposedBy", "updatedBy", "decidedAt", "decisionReason") VALUES (
  '01938a00-0000-7000-8000-000000000001', 1, 'APPROVED', DATE '2026-01-01',
  '{
    "placements": {
      "P1_HOME_HERO": { "baseFareRupees": 600, "capacity": 5 },
      "P2_CATEGORY_BANNER": { "baseFareRupees": 350, "capacity": 1 },
      "P3_SPONSORED_PRODUCT": { "baseFareRupees": 250, "capacity": 2 },
      "P4_FEED_CARD": { "baseFareRupees": 300, "capacity": 4 },
      "P5_INTERSTITIAL": { "baseFareRupees": 900, "capacity": 1 },
      "P6_CLEARANCE": { "baseFareRupees": 200, "capacity": 3 }
    },
    "fillBuckets": [
      { "tag": "SAVER", "upToPercent": 40, "multiplier": 0.85 },
      { "tag": "STANDARD", "upToPercent": 70, "multiplier": 1 },
      { "tag": "FLEX", "upToPercent": 90, "multiplier": 1.25 },
      { "tag": "LAST_SLOTS", "upToPercent": 100, "multiplier": 1.5 }
    ],
    "seasons": { "LEAN": 0.85, "NORMAL": 1, "PEAK": 1.25 },
    "seasonCalendar": [],
    "leadTime": { "earlyDays": 21, "earlyMultiplier": 0.95, "lateDays": 7, "lateMultiplier": 1.1 },
    "lastMinute": { "hours": 48, "multiplier": 0.7 },
    "clamp": { "min": 0.6, "max": 2 },
    "blackoutDays": [],
    "minAudienceFarms": 25,
    "frequencyCap": 3,
    "holdMinutes": 15,
    "topUpBonus": { "minRupees": 100000, "percent": 5 },
    "launchPartnerPercent": 25,
    "workingHours": { "timezone": "Asia/Kolkata", "weekdays": [1, 2, 3, 4, 5, 6], "start": "09:30", "end": "18:30" },
    "holidays": [],
    "reviewSlaMinutes": { "authorization": 240, "validation": 540, "clinical": 540 }
  }'::jsonb,
  'Launch rate card (seeded by migration).',
  '00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000', CURRENT_TIMESTAMP,
  'Indicative base fares from Consolidated Requirements §16; validate with the anchor vendors before go-live.'
);
