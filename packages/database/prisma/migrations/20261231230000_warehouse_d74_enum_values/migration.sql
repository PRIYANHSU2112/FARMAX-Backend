-- D-74 warehouse Figma v2. New enum values get their OWN migration: Postgres cannot use a value in
-- the transaction that added it.
ALTER TYPE "WmsMovementType" ADD VALUE 'RECEIPT_VOID';
ALTER TYPE "WmsExceptionType" ADD VALUE 'BIN_CAPACITY';
ALTER TYPE "WmsExceptionType" ADD VALUE 'BIN_TEMPERATURE';
ALTER TYPE "WmsExceptionType" ADD VALUE 'BIN_LOCATION';
