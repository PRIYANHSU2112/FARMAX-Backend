-- D-71: referral reward journals (own migration: a new enum value cannot be used in the same transaction).
ALTER TYPE "PointsJournalKind" ADD VALUE 'REFERRAL';
