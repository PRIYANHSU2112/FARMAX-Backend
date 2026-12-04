-- D-67 amendment (2026-12-04): manual driver payouts. Finance approves, the warehouse pays by hand
-- and records it; the driver's account is stored encrypted for the releaser.
ALTER TABLE "logistics_bank_accounts" ALTER COLUMN "fundAccountId" DROP NOT NULL;
ALTER TABLE "logistics_bank_accounts" ADD COLUMN "payeeCipher" BYTEA,
ADD COLUMN "payeeKeyId" SMALLINT;

ALTER TABLE "logistics_earning_statements" ADD COLUMN "releasedBy" UUID,
ADD COLUMN "payoutMethod" VARCHAR(16),
ADD COLUMN "payoutNote" VARCHAR(300),
ADD COLUMN "payeeBankAccountId" UUID;

UPDATE "notification_templates"
SET "body" = 'Your earnings of {{date}} ({{amount}}) are approved. Your warehouse pays them to your bank, usually the next working day.'
WHERE "key" = 'logistics.statement_approved';
