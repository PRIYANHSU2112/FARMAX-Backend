-- D-81 P1: VET user type for the FarmX Vet doctor app (phone OTP, app=VET).
-- RoleAudience mirrors UserType on purpose (access.prisma).
-- Enum-only migration: a new enum value cannot be used inside the transaction that adds it.
ALTER TYPE "UserType" ADD VALUE IF NOT EXISTS 'VET';
ALTER TYPE "RoleAudience" ADD VALUE IF NOT EXISTS 'VET';
