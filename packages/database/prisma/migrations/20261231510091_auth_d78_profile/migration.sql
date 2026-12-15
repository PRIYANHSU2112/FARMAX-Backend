-- D-78 C54 profile + work fields, N28 preferences. Nullable / defaulted: no rewrite of existing rows.
ALTER TABLE "users"
  ADD COLUMN "dateFormat" VARCHAR(10) NOT NULL DEFAULT 'DD/MM/YYYY',
  ADD COLUMN "defaultWarehouseId" UUID,
  ADD COLUMN "preferencesVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "dateOfBirth" DATE,
  ADD COLUMN "gender" VARCHAR(16),
  ADD COLUMN "addresses" JSONB,
  ADD COLUMN "department" VARCHAR(80),
  ADD COLUMN "reportingToUserId" UUID,
  ADD COLUMN "joinedAt" DATE,
  ADD COLUMN "employmentType" VARCHAR(20);
