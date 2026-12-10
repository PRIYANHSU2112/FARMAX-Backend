-- D-72: text-only CUSTOM benefits (own migration: a new enum value cannot be used in the same transaction).
ALTER TYPE "MembershipBenefitType" ADD VALUE 'CUSTOM';
