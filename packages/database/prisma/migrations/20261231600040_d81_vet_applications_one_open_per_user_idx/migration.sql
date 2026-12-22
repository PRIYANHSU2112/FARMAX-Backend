-- D-81 P1: one open application (DRAFT, SUBMITTED, UNDER_REVIEW, NEEDS_CHANGES) per applicant.
-- Single statement: CREATE INDEX CONCURRENTLY cannot run inside a transaction.
CREATE UNIQUE INDEX CONCURRENTLY "vet_applications_one_open_per_user_key"
  ON "vet_applications" ("applicantUserId") WHERE "status" IN ('DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'NEEDS_CHANGES');
