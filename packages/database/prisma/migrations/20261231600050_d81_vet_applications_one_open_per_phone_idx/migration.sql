-- D-81 P1: one open application (DRAFT, SUBMITTED, UNDER_REVIEW, NEEDS_CHANGES) per phone.
-- Single statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
CREATE UNIQUE INDEX CONCURRENTLY "vet_applications_one_open_per_phone_key"
  ON "vet_applications" ("phone") WHERE "status" IN ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'NEEDS_CHANGES');
