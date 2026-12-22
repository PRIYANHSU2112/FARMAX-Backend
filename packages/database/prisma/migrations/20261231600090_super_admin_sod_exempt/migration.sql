-- Super Admin may approve their own requests (maker = checker). The database cannot see roles, so
-- the maker ≠ checker rule now lives in the services only (strict for every other role).

ALTER TABLE "wallet_adjustments" DROP CONSTRAINT IF EXISTS "wallet_adjustments_sod_chk";
ALTER TABLE "ad_rate_cards" DROP CONSTRAINT IF EXISTS "ad_rate_cards_sod_chk";
ALTER TABLE "ad_adjustments" DROP CONSTRAINT IF EXISTS "ad_adjustments_sod_chk";
ALTER TABLE "logistics_delivery_rate_publishes" DROP CONSTRAINT IF EXISTS "logistics_delivery_rate_publishes_sod";

-- Same checks as before, minus "releasedBy <> enteredBy".
ALTER TABLE "vet_lab_results" DROP CONSTRAINT IF EXISTS "vet_lab_results_chk";
ALTER TABLE "vet_lab_results" ADD CONSTRAINT "vet_lab_results_chk"
  CHECK ("status" <> 'RELEASED' OR ("releasedBy" IS NOT NULL AND "releasedAt" IS NOT NULL));

-- Same checks as before, minus "publishedBy <> createdBy / updatedBy".
ALTER TABLE "membership_program_versions" DROP CONSTRAINT IF EXISTS "membership_program_versions_publish_chk";
ALTER TABLE "membership_program_versions" ADD CONSTRAINT "membership_program_versions_publish_chk" CHECK (
  "status" <> 'PUBLISHED' OR (
    "effectiveFrom" IS NOT NULL AND "publishedBy" IS NOT NULL AND "publishedAt" IS NOT NULL
  )
);
