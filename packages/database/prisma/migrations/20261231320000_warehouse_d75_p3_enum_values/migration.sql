-- D-75 P3 packing. New enum values get their OWN migration: Postgres cannot use a value in the
-- transaction that added it.
ALTER TYPE "WmsAlertType" ADD VALUE 'PACK_MATERIAL';
