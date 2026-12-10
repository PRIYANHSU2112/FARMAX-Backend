-- D-73 Phase 3: creatives (Creative Studio + eight prechecks), review words, review gates on
-- bookings. ad_creatives / ad_review_terms are new; ad_bookings / ad_booking_events get columns
-- (their queue index is a separate CONCURRENTLY migration).

-- CreateEnum
CREATE TYPE "AdCreativeFormat" AS ENUM ('IMAGE', 'VIDEO');
CREATE TYPE "AdCreativeSource" AS ENUM ('STUDIO', 'UPLOAD');
CREATE TYPE "AdCreativeStatus" AS ENUM ('DRAFT', 'READY');
CREATE TYPE "AdReviewTermKind" AS ENUM ('BANNED_WORD', 'PROHIBITED_CLAIM', 'DISEASE_TERM');

-- AlterTable
ALTER TABLE "ad_booking_events" ADD COLUMN     "codes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "gate" VARCHAR(16),
ADD COLUMN     "suggestedText" VARCHAR(500);

-- AlterTable
ALTER TABLE "ad_bookings" ADD COLUMN     "authorizedAt" TIMESTAMP(3),
ADD COLUMN     "authorizedBy" UUID,
ADD COLUMN     "clinicalAt" TIMESTAMP(3),
ADD COLUMN     "clinicalBy" UUID,
ADD COLUMN     "creativeVersion" INTEGER,
ADD COLUMN     "gateEnteredAt" TIMESTAMP(3),
ADD COLUMN     "needsClinical" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "returnCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "returnCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "slaBreachedAt" TIMESTAMP(3),
ADD COLUMN     "slaDueAt" TIMESTAMP(3),
ADD COLUMN     "validatedAt" TIMESTAMP(3),
ADD COLUMN     "validatedBy" UUID;

-- CreateTable
CREATE TABLE "ad_creatives" (
    "id" UUID NOT NULL,
    "advertiserId" UUID NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "source" "AdCreativeSource" NOT NULL,
    "templateCode" VARCHAR(40),
    "format" "AdCreativeFormat" NOT NULL,
    "productId" UUID,
    "variantId" UUID,
    "layers" JSONB NOT NULL,
    "renditions" JSONB NOT NULL DEFAULT '{}',
    "precheck" JSONB NOT NULL DEFAULT '[]',
    "precheckAt" TIMESTAMP(3),
    "status" "AdCreativeStatus" NOT NULL DEFAULT 'DRAFT',
    "needsClinical" BOOLEAN NOT NULL DEFAULT false,
    "createdBy" UUID NOT NULL,
    "updatedBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_creatives_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_review_terms" (
    "id" UUID NOT NULL,
    "kind" "AdReviewTermKind" NOT NULL,
    "term" VARCHAR(80) NOT NULL,
    "suggestion" VARCHAR(160),
    "note" VARCHAR(300),
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_review_terms_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ad_review_terms_term_chk" CHECK ("term" = lower(btrim("term")) AND "term" <> '')
);

-- CreateIndex
CREATE INDEX "ad_creatives_advertiserId_createdAt_id_idx" ON "ad_creatives"("advertiserId", "createdAt", "id");
CREATE UNIQUE INDEX "ad_review_terms_kind_term_key" ON "ad_review_terms"("kind", "term");

-- Starter review words (admin edits them in Banned & Claim Words).
INSERT INTO "ad_review_terms" ("id", "kind", "term", "suggestion") VALUES
  ('01a252f3-3400-7802-a52f-c12dd2087750', 'BANNED_WORD'::"AdReviewTermKind", 'guaranteed', NULL),
  ('01a252f3-3401-71fa-ae53-289a759bcf32', 'BANNED_WORD'::"AdReviewTermKind", 'miracle', NULL),
  ('01a252f3-3402-7d21-9d58-a3da22020655', 'BANNED_WORD'::"AdReviewTermKind", 'magic', NULL),
  ('01a252f3-3403-71d5-b1b8-6490c243598c', 'BANNED_WORD'::"AdReviewTermKind", 'no side effects', NULL),
  ('01a252f3-3404-7d8d-9291-d4552c9bc9f6', 'BANNED_WORD'::"AdReviewTermKind", '100% safe', NULL),
  ('01a252f3-3405-7306-8191-c07b6e4c73c3', 'BANNED_WORD'::"AdReviewTermKind", 'risk free', NULL),
  ('01a252f3-3406-7919-a432-8da5811ad47c', 'BANNED_WORD'::"AdReviewTermKind", 'cheapest', NULL),
  ('01a252f3-3407-7bfc-95bc-a3f9ca868a30', 'BANNED_WORD'::"AdReviewTermKind", 'best in india', NULL),
  ('01a252f3-3408-7dbc-a5f6-406eeef81bbe', 'PROHIBITED_CLAIM'::"AdReviewTermKind", 'stops', 'aids protection against'),
  ('01a252f3-3409-7bac-b91e-4f418cbcc2b4', 'PROHIBITED_CLAIM'::"AdReviewTermKind", 'cures', 'aids recovery from'),
  ('01a252f3-340a-795b-80c6-67ec0574372a', 'PROHIBITED_CLAIM'::"AdReviewTermKind", 'prevents', 'helps protect against'),
  ('01a252f3-340b-7ea8-9443-39bf41a073e7', 'PROHIBITED_CLAIM'::"AdReviewTermKind", '100% protection', 'aids protection against'),
  ('01a252f3-340c-76b0-a056-5ba9256174fb', 'PROHIBITED_CLAIM'::"AdReviewTermKind", 'eliminates', 'helps reduce'),
  ('01a252f3-340d-75f9-82f1-ba518ebd4716', 'PROHIBITED_CLAIM'::"AdReviewTermKind", 'kills all', 'helps control'),
  ('01a252f3-340e-78a6-ab05-b7ab22a7313d', 'PROHIBITED_CLAIM'::"AdReviewTermKind", 'instant cure', 'supports recovery from'),
  ('01a252f3-340f-7a4a-8d5a-89a9f5bd2356', 'DISEASE_TERM'::"AdReviewTermKind", 'ibd', NULL),
  ('01a252f3-3410-78c8-95bb-08fda7886602', 'DISEASE_TERM'::"AdReviewTermKind", 'gumboro', NULL),
  ('01a252f3-3411-711b-b5d2-f896157edc3c', 'DISEASE_TERM'::"AdReviewTermKind", 'newcastle', NULL),
  ('01a252f3-3412-7162-b3ca-a4a585f2c7a2', 'DISEASE_TERM'::"AdReviewTermKind", 'ranikhet', NULL),
  ('01a252f3-3413-7252-a0b9-04c1a98bec10', 'DISEASE_TERM'::"AdReviewTermKind", 'marek', NULL),
  ('01a252f3-3414-79c5-81d0-1634f763f80d', 'DISEASE_TERM'::"AdReviewTermKind", 'coccidiosis', NULL),
  ('01a252f3-3415-7817-9188-a5cc09a93eb9', 'DISEASE_TERM'::"AdReviewTermKind", 'fowl pox', NULL),
  ('01a252f3-3416-723a-b41c-01c5b057f421', 'DISEASE_TERM'::"AdReviewTermKind", 'avian influenza', NULL),
  ('01a252f3-3417-7e62-9c3f-487aef37d579', 'DISEASE_TERM'::"AdReviewTermKind", 'bird flu', NULL),
  ('01a252f3-3418-7fb9-9285-10a7da4dc5e5', 'DISEASE_TERM'::"AdReviewTermKind", 'crd', NULL),
  ('01a252f3-3419-7dcb-8bdb-7209b40a99c9', 'DISEASE_TERM'::"AdReviewTermKind", 'mycoplasma', NULL),
  ('01a252f3-341a-7516-9670-c0503aaf962f', 'DISEASE_TERM'::"AdReviewTermKind", 'salmonella', NULL),
  ('01a252f3-341b-7112-8766-2e7d6fc34433', 'DISEASE_TERM'::"AdReviewTermKind", 'colibacillosis', NULL),
  ('01a252f3-341c-7178-a535-e8c47ef7a619', 'DISEASE_TERM'::"AdReviewTermKind", 'infectious bronchitis', NULL),
  ('01a252f3-341d-7ffc-ad09-f1e84094bf42', 'DISEASE_TERM'::"AdReviewTermKind", 'fowl cholera', NULL);
