-- D-75 warehouse Figma v3. New enum values get their OWN migration: Postgres cannot use a value in
-- the transaction that added it.
ALTER TYPE "WmsAlertType" ADD VALUE 'INVOICE';
