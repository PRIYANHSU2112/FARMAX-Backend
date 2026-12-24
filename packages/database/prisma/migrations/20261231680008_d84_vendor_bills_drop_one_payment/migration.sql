-- D-84: a run can be paid again after the bank returned a payment (unique per run + attempt now).
DROP INDEX CONCURRENTLY IF EXISTS "vendor_payments_runId_key";
