-- D-81 P1: replaced by the open-application index of 20261231600040 / 600050 (a subset of it).
-- Single statement: DROP INDEX CONCURRENTLY cannot run inside a transaction.
DROP INDEX CONCURRENTLY IF EXISTS "vet_applications_one_submitted_per_phone_key";
