-- D-81: account deletion steps as a legal page (the Play Store deletion link). Own file: a new
-- enum value cannot be used in the transaction that adds it.
ALTER TYPE "LegalDocKind" ADD VALUE IF NOT EXISTS 'ACCOUNT_DELETION';
