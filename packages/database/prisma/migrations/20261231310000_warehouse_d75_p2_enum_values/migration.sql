-- D-75 P2 picking. New enum values get their OWN migration: Postgres cannot use a value in the
-- transaction that added it.
ALTER TYPE "WmsPickBatchStatus" ADD VALUE 'RELEASED';
ALTER TYPE "WmsPickBatchStatus" ADD VALUE 'CANCELLED';
ALTER TYPE "WmsExceptionCause" ADD VALUE 'WRONG_BATCH' BEFORE 'OTHER';
