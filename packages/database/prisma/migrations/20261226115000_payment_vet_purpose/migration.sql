-- D-63 (vet-service fees). The new enum value gets its OWN migration: Postgres cannot use a value
-- in the transaction that added it (the CHECKs in 20261226116000_payment_vet_service use it).
ALTER TYPE "PaymentPurpose" ADD VALUE 'VET_SERVICE';

-- CreateEnum
CREATE TYPE "PaymentReferenceType" AS ENUM ('CONSULTATION', 'LAB_BOOKING');
