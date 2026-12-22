-- D-81 P1: new enum values. Enum-only migration: a new value cannot be used inside the
-- transaction that adds it, so the CHECKs and indexes that use them come in later files.
-- COMPANY = a vendor's vet (P10). Applications: DRAFT … WITHDRAWN (FarmX Vet app onboarding).
ALTER TYPE "VetKind" ADD VALUE IF NOT EXISTS 'COMPANY';
ALTER TYPE "VetApplicationStatus" ADD VALUE IF NOT EXISTS 'UNDER_REVIEW';
ALTER TYPE "VetApplicationStatus" ADD VALUE IF NOT EXISTS 'NEEDS_CHANGES';
ALTER TYPE "VetApplicationStatus" ADD VALUE IF NOT EXISTS 'WITHDRAWN';
ALTER TYPE "VetApplicationStatus" ADD VALUE IF NOT EXISTS 'DRAFT';
