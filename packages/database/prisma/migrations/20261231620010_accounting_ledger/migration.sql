-- accounting-service step 1: chart of accounts, parties, journals and lines, balances, months, vouchers,
-- settings (TEST / LIVE), numbers, audit. New tables only; nothing existing is touched.

-- CreateEnum
CREATE TYPE "AccAccountType" AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE');

-- CreateTable
CREATE TABLE "acc_accounts" (
    "id" UUID NOT NULL,
    "code" VARCHAR(10) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "type" "AccAccountType" NOT NULL,
    "groupName" VARCHAR(60) NOT NULL,
    "systemKey" VARCHAR(40),
    "partyType" VARCHAR(10),
    "gstinRequired" BOOLEAN NOT NULL DEFAULT false,
    "description" VARCHAR(300),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acc_parties" (
    "id" UUID NOT NULL,
    "type" VARCHAR(10) NOT NULL,
    "refId" UUID,
    "name" VARCHAR(160) NOT NULL,
    "gstin" VARCHAR(15),
    "relatedParty" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_parties_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acc_journals" (
    "id" UUID NOT NULL,
    "journalNo" VARCHAR(24) NOT NULL,
    "entryDate" DATE NOT NULL,
    "period" VARCHAR(7) NOT NULL,
    "sourceType" VARCHAR(20) NOT NULL,
    "sourceKey" VARCHAR(120) NOT NULL,
    "sourceNo" VARCHAR(40),
    "narration" VARCHAR(500) NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "postedBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "acc_journals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acc_journal_lines" (
    "id" BIGSERIAL NOT NULL,
    "journalId" UUID NOT NULL,
    "lineNo" INTEGER NOT NULL,
    "accountId" UUID NOT NULL,
    "entryDate" DATE NOT NULL,
    "debitPaise" BIGINT NOT NULL DEFAULT 0,
    "creditPaise" BIGINT NOT NULL DEFAULT 0,
    "partyId" UUID,
    "gstin" VARCHAR(15),
    "warehouseId" UUID,
    "note" VARCHAR(200),

    CONSTRAINT "acc_journal_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acc_balances" (
    "accountId" UUID NOT NULL,
    "period" VARCHAR(7) NOT NULL,
    "gstin" VARCHAR(15) NOT NULL DEFAULT '',
    "debitPaise" BIGINT NOT NULL,
    "creditPaise" BIGINT NOT NULL,

    CONSTRAINT "acc_balances_pkey" PRIMARY KEY ("accountId","period","gstin")
);

-- CreateTable
CREATE TABLE "acc_party_balances" (
    "partyId" UUID NOT NULL,
    "accountId" UUID NOT NULL,
    "period" VARCHAR(7) NOT NULL,
    "debitPaise" BIGINT NOT NULL,
    "creditPaise" BIGINT NOT NULL,

    CONSTRAINT "acc_party_balances_pkey" PRIMARY KEY ("partyId","accountId","period")
);

-- CreateTable
CREATE TABLE "acc_periods" (
    "period" VARCHAR(7) NOT NULL,
    "status" VARCHAR(8) NOT NULL DEFAULT 'OPEN',
    "lockedBy" UUID,
    "lockedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "acc_periods_pkey" PRIMARY KEY ("period")
);

-- CreateTable
CREATE TABLE "acc_reopen_requests" (
    "id" UUID NOT NULL,
    "period" VARCHAR(7) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'PENDING',
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "acc_reopen_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acc_settings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "ledgerMode" VARCHAR(4) NOT NULL DEFAULT 'TEST',
    "booksStartDate" DATE,
    "rebuiltAt" TIMESTAMP(3),
    "rebuiltBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acc_sequences" (
    "kind" VARCHAR(4) NOT NULL,
    "fy" VARCHAR(4) NOT NULL,
    "next" INTEGER NOT NULL,

    CONSTRAINT "acc_sequences_pkey" PRIMARY KEY ("kind","fy")
);

-- CreateTable
CREATE TABLE "acc_audit_log" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "action" VARCHAR(60) NOT NULL,
    "targetType" VARCHAR(20) NOT NULL,
    "targetId" VARCHAR(60) NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "reason" VARCHAR(500),
    "ip" VARCHAR(64),
    "requestId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "acc_audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "acc_vouchers" (
    "id" UUID NOT NULL,
    "voucherNo" VARCHAR(24) NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "entryDate" DATE NOT NULL,
    "narration" VARCHAR(500) NOT NULL,
    "lines" JSONB NOT NULL,
    "totalPaise" BIGINT NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'PENDING_APPROVAL',
    "reversesId" UUID,
    "makerId" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "acc_vouchers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "acc_accounts_code_key" ON "acc_accounts"("code");

-- CreateIndex
CREATE UNIQUE INDEX "acc_accounts_name_key" ON "acc_accounts"("name");

-- CreateIndex
CREATE UNIQUE INDEX "acc_accounts_systemKey_key" ON "acc_accounts"("systemKey");

-- CreateIndex
CREATE INDEX "acc_parties_type_name_id_idx" ON "acc_parties"("type", "name", "id");

-- CreateIndex
CREATE UNIQUE INDEX "acc_parties_type_refId_key" ON "acc_parties"("type", "refId");

-- CreateIndex
CREATE UNIQUE INDEX "acc_journals_journalNo_key" ON "acc_journals"("journalNo");

-- CreateIndex
CREATE UNIQUE INDEX "acc_journals_sourceKey_key" ON "acc_journals"("sourceKey");

-- CreateIndex
CREATE INDEX "acc_journals_entryDate_id_idx" ON "acc_journals"("entryDate" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "acc_journals_sourceType_entryDate_id_idx" ON "acc_journals"("sourceType", "entryDate" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "acc_journal_lines_accountId_entryDate_id_idx" ON "acc_journal_lines"("accountId", "entryDate", "id");

-- CreateIndex
CREATE INDEX "acc_journal_lines_partyId_entryDate_id_idx" ON "acc_journal_lines"("partyId", "entryDate", "id");

-- CreateIndex
CREATE UNIQUE INDEX "acc_journal_lines_journalId_lineNo_key" ON "acc_journal_lines"("journalId", "lineNo");

-- CreateIndex
CREATE INDEX "acc_reopen_requests_status_id_idx" ON "acc_reopen_requests"("status", "id" DESC);

-- CreateIndex
CREATE INDEX "acc_audit_log_targetId_createdAt_idx" ON "acc_audit_log"("targetId", "createdAt");

-- CreateIndex
CREATE INDEX "acc_audit_log_targetType_id_idx" ON "acc_audit_log"("targetType", "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "acc_vouchers_voucherNo_key" ON "acc_vouchers"("voucherNo");

-- CreateIndex
CREATE INDEX "acc_vouchers_kind_status_id_idx" ON "acc_vouchers"("kind", "status", "id" DESC);

-- CreateIndex
CREATE INDEX "acc_vouchers_kind_id_idx" ON "acc_vouchers"("kind", "id" DESC);

-- AddForeignKey
ALTER TABLE "acc_journal_lines" ADD CONSTRAINT "acc_journal_lines_journalId_fkey" FOREIGN KEY ("journalId") REFERENCES "acc_journals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acc_journal_lines" ADD CONSTRAINT "acc_journal_lines_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "acc_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acc_journal_lines" ADD CONSTRAINT "acc_journal_lines_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "acc_parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acc_balances" ADD CONSTRAINT "acc_balances_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "acc_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "acc_party_balances" ADD CONSTRAINT "acc_party_balances_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "acc_parties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Rules the database keeps by itself (hand-written; Prisma cannot express them) ───

ALTER TABLE "acc_journal_lines" ADD CONSTRAINT "acc_journal_lines_one_side_chk" CHECK (
  ("debitPaise" > 0 AND "creditPaise" = 0) OR ("creditPaise" > 0 AND "debitPaise" = 0));
ALTER TABLE "acc_journals" ADD CONSTRAINT "acc_journals_total_chk" CHECK ("totalPaise" > 0);
ALTER TABLE "acc_journals" ADD CONSTRAINT "acc_journals_period_chk" CHECK ("period" = to_char("entryDate"::timestamp, 'YYYY-MM'));
ALTER TABLE "acc_periods" ADD CONSTRAINT "acc_periods_chk" CHECK (
  "period" ~ '^\d{4}-(0[1-9]|1[0-2])$' AND "status" IN ('OPEN', 'LOCKED') AND (("status" = 'LOCKED') = ("lockedAt" IS NOT NULL)));
ALTER TABLE "acc_settings" ADD CONSTRAINT "acc_settings_chk" CHECK (
  "id" = 1 AND "ledgerMode" IN ('TEST', 'LIVE')
  AND ("booksStartDate" IS NULL OR EXTRACT(DAY FROM "booksStartDate") = 1)
  AND ("ledgerMode" = 'TEST' OR "booksStartDate" IS NOT NULL));
ALTER TABLE "acc_parties" ADD CONSTRAINT "acc_parties_type_chk" CHECK (
  "type" IN ('VENDOR', 'SUPPLIER', 'PROVIDER', 'DRIVER', 'CUSTOMER', 'OTHER'));
ALTER TABLE "acc_vouchers" ADD CONSTRAINT "acc_vouchers_chk" CHECK (
  "kind" IN ('MANUAL', 'OPENING') AND "status" IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED')
  AND "totalPaise" > 0
  -- Never self-approved, Super Admin included (recorded exception to D-82).
  AND ("status" <> 'APPROVED' OR ("decidedBy" IS NOT NULL AND "decidedBy" <> "makerId")));
ALTER TABLE "acc_reopen_requests" ADD CONSTRAINT "acc_reopen_requests_chk" CHECK (
  "status" IN ('PENDING', 'APPROVED', 'REJECTED')
  AND ("status" <> 'APPROVED' OR ("decidedBy" IS NOT NULL AND "decidedBy" <> "requestedBy")));

-- One set of opening balances, one open reversal per voucher, one open request per month.
CREATE UNIQUE INDEX "acc_vouchers_one_opening" ON "acc_vouchers" ("kind")
  WHERE "kind" = 'OPENING' AND "status" IN ('PENDING_APPROVAL', 'APPROVED');
CREATE UNIQUE INDEX "acc_vouchers_one_reversal" ON "acc_vouchers" ("reversesId")
  WHERE "reversesId" IS NOT NULL AND "status" IN ('PENDING_APPROVAL', 'APPROVED');
CREATE UNIQUE INDEX "acc_reopen_requests_one_pending" ON "acc_reopen_requests" ("period") WHERE "status" = 'PENDING';

-- Settings: LIVE is one-way, its start date is fixed, the row stays.
CREATE FUNCTION "acc_settings_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'acc_settings: % refused', TG_OP USING ERRCODE = '42501';
  END IF;
  IF OLD."ledgerMode" = 'LIVE' AND (NEW."ledgerMode" <> 'LIVE' OR NEW."booksStartDate" IS DISTINCT FROM OLD."booksStartDate") THEN
    RAISE EXCEPTION 'the live books cannot go back to test or change their start date' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "acc_settings_guard" BEFORE UPDATE OR DELETE ON "acc_settings"
  FOR EACH ROW EXECUTE FUNCTION "acc_settings_guard"();
CREATE TRIGGER "acc_settings_no_truncate" BEFORE TRUNCATE ON "acc_settings"
  FOR EACH STATEMENT EXECUTE FUNCTION "forbid_audit_mutation"();

-- Posted rows never change. DELETE passes only for the Rebuild of the TEST books: it sets
-- acc.rebuild = 'on' for its own transaction.
CREATE FUNCTION "acc_ledger_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('acc.rebuild', true) = 'on'
     AND (SELECT "ledgerMode" FROM "acc_settings" WHERE "id" = 1) = 'TEST' THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'posted entries cannot be changed: % on "%" refused; post a reversing entry', TG_OP, TG_TABLE_NAME
    USING ERRCODE = '42501';
END $$;
CREATE TRIGGER "acc_journals_append_only" BEFORE UPDATE OR DELETE OR TRUNCATE ON "acc_journals"
  FOR EACH STATEMENT EXECUTE FUNCTION "acc_ledger_guard"();
CREATE TRIGGER "acc_journal_lines_append_only" BEFORE UPDATE OR DELETE OR TRUNCATE ON "acc_journal_lines"
  FOR EACH STATEMENT EXECUTE FUNCTION "acc_ledger_guard"();
CREATE TRIGGER "acc_balances_no_clear" BEFORE DELETE OR TRUNCATE ON "acc_balances"
  FOR EACH STATEMENT EXECUTE FUNCTION "acc_ledger_guard"();
CREATE TRIGGER "acc_periods_no_clear" BEFORE DELETE OR TRUNCATE ON "acc_periods"
  FOR EACH STATEMENT EXECUTE FUNCTION "acc_ledger_guard"();
CREATE TRIGGER "acc_party_balances_no_clear" BEFORE DELETE OR TRUNCATE ON "acc_party_balances"
  FOR EACH STATEMENT EXECUTE FUNCTION "acc_ledger_guard"();

-- Balances change only from inside the lines trigger (depth > 1).
CREATE FUNCTION "acc_balance_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'balances are written by the ledger only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "acc_balances_guard" BEFORE INSERT OR UPDATE ON "acc_balances"
  FOR EACH ROW EXECUTE FUNCTION "acc_balance_guard"();
CREATE TRIGGER "acc_party_balances_guard" BEFORE INSERT OR UPDATE ON "acc_party_balances"
  FOR EACH ROW EXECUTE FUNCTION "acc_balance_guard"();

-- An entry needs an open month: no LOCKED month on or after it, and in LIVE books no date before
-- their start. The settings row is the gate: postings share it, locking a month or a rebuild takes it.
CREATE FUNCTION "acc_journal_period_open"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
BEGIN
  SELECT "ledgerMode", "booksStartDate" INTO s FROM "acc_settings" WHERE "id" = 1 FOR SHARE;
  IF s."ledgerMode" = 'LIVE' AND NEW."entryDate" < s."booksStartDate" THEN
    RAISE EXCEPTION 'the live books start on %', s."booksStartDate" USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM "acc_periods" WHERE "period" >= NEW."period" AND "status" = 'LOCKED') THEN
    RAISE EXCEPTION 'the month % is locked', NEW."period" USING ERRCODE = '42501';
  END IF;
  INSERT INTO "acc_periods" ("period") VALUES (NEW."period") ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER "acc_journals_period_open" BEFORE INSERT ON "acc_journals"
  FOR EACH ROW EXECUTE FUNCTION "acc_journal_period_open"();

-- Balances, once per INSERT statement, always in the same row order (no deadlock between postings).
CREATE FUNCTION "acc_lines_to_balances"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM new_lines l JOIN "acc_journals" j ON j."id" = l."journalId" WHERE j."entryDate" <> l."entryDate") THEN
    RAISE EXCEPTION 'a line must carry the date of its journal' USING ERRCODE = 'check_violation';
  END IF;
  INSERT INTO "acc_balances" AS b ("accountId", "period", "gstin", "debitPaise", "creditPaise")
  SELECT l."accountId", to_char(l."entryDate"::timestamp, 'YYYY-MM'), COALESCE(l."gstin", ''), SUM(l."debitPaise"), SUM(l."creditPaise")
  FROM new_lines l GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  ON CONFLICT ("accountId", "period", "gstin") DO UPDATE
    SET "debitPaise" = b."debitPaise" + EXCLUDED."debitPaise", "creditPaise" = b."creditPaise" + EXCLUDED."creditPaise";
  INSERT INTO "acc_party_balances" AS b ("partyId", "accountId", "period", "debitPaise", "creditPaise")
  SELECT l."partyId", l."accountId", to_char(l."entryDate"::timestamp, 'YYYY-MM'), SUM(l."debitPaise"), SUM(l."creditPaise")
  FROM new_lines l WHERE l."partyId" IS NOT NULL GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
  ON CONFLICT ("partyId", "accountId", "period") DO UPDATE
    SET "debitPaise" = b."debitPaise" + EXCLUDED."debitPaise", "creditPaise" = b."creditPaise" + EXCLUDED."creditPaise";
  RETURN NULL;
END $$;
CREATE TRIGGER "acc_journal_lines_to_balances" AFTER INSERT ON "acc_journal_lines"
  REFERENCING NEW TABLE AS new_lines FOR EACH STATEMENT EXECUTE FUNCTION "acc_lines_to_balances"();

-- At COMMIT every journal has ≥ 2 lines and debits = credits = its total.
CREATE FUNCTION "acc_assert_balanced"(jid UUID) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  n INT;
  dr NUMERIC;
  cr NUMERIC;
  total BIGINT;
BEGIN
  SELECT "totalPaise" INTO total FROM "acc_journals" WHERE "id" = jid;
  SELECT COUNT(*), COALESCE(SUM("debitPaise"), 0), COALESCE(SUM("creditPaise"), 0) INTO n, dr, cr
    FROM "acc_journal_lines" WHERE "journalId" = jid;
  IF n < 2 OR dr <> cr OR dr <> total THEN
    RAISE EXCEPTION 'journal % does not balance (lines %, debit %, credit %, total %)', jid, n, dr, cr, total
      USING ERRCODE = 'check_violation';
  END IF;
END $$;
CREATE FUNCTION "acc_journal_balanced"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "acc_assert_balanced"(NEW."id");
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "acc_journals_balanced" AFTER INSERT ON "acc_journals"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "acc_journal_balanced"();
-- Lines too, so a line added to a posted journal is caught.
CREATE FUNCTION "acc_line_balanced"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "acc_assert_balanced"(NEW."journalId");
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "acc_journal_lines_balanced" AFTER INSERT ON "acc_journal_lines"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "acc_line_balanced"();

-- A decided voucher keeps what was approved.
CREATE FUNCTION "acc_voucher_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'vouchers are kept: % refused', TG_OP USING ERRCODE = '42501';
  END IF;
  IF (NEW."voucherNo", NEW."kind", NEW."entryDate", NEW."narration", NEW."lines", NEW."totalPaise", NEW."makerId", NEW."reversesId")
     IS DISTINCT FROM
     (OLD."voucherNo", OLD."kind", OLD."entryDate", OLD."narration", OLD."lines", OLD."totalPaise", OLD."makerId", OLD."reversesId")
  THEN
    RAISE EXCEPTION 'a voucher cannot be edited: cancel it and make a new one' USING ERRCODE = '42501';
  END IF;
  -- Approved opening balances may be withdrawn while the books are in test mode; nothing else moves.
  IF OLD."status" <> 'PENDING_APPROVAL' AND NEW."status" <> OLD."status" AND NOT (
    OLD."status" = 'APPROVED' AND NEW."status" = 'CANCELLED' AND OLD."kind" = 'OPENING'
    AND (SELECT "ledgerMode" FROM "acc_settings" WHERE "id" = 1) = 'TEST') THEN
    RAISE EXCEPTION 'voucher % is already %', OLD."voucherNo", OLD."status" USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "acc_vouchers_guard" BEFORE UPDATE OR DELETE ON "acc_vouchers"
  FOR EACH ROW EXECUTE FUNCTION "acc_voucher_guard"();
CREATE TRIGGER "acc_vouchers_no_truncate" BEFORE TRUNCATE ON "acc_vouchers"
  FOR EACH STATEMENT EXECUTE FUNCTION "forbid_audit_mutation"();

CREATE TRIGGER "acc_audit_log_append_only" BEFORE UPDATE OR DELETE ON "acc_audit_log"
  FOR EACH ROW EXECUTE FUNCTION "forbid_audit_mutation"();
CREATE TRIGGER "acc_audit_log_no_truncate" BEFORE TRUNCATE ON "acc_audit_log"
  FOR EACH STATEMENT EXECUTE FUNCTION "forbid_audit_mutation"();

-- ─── Seed: the settings row and the chart of accounts the plan's entries use ───

INSERT INTO "acc_settings" ("id", "updatedAt") VALUES (1, now());

INSERT INTO "acc_accounts" ("id", "code", "name", "type", "groupName", "systemKey", "partyType", "gstinRequired", "updatedAt")
SELECT gen_random_uuid(), v.code, v.name, v.type::"AccAccountType", v.grp, v.key, v.party, v.gst, now()
FROM (VALUES
  ('1010', 'Bank account', 'ASSET', 'Cash and bank', 'BANK', NULL, false),
  ('1020', 'RazorpayX account', 'ASSET', 'Cash and bank', 'RAZORPAYX', NULL, false),
  ('1100', 'Razorpay clearing', 'ASSET', 'Other current assets', 'GATEWAY_CLEARING', NULL, false),
  ('1200', 'Input GST awaiting match', 'ASSET', 'Input GST', 'INPUT_GST_PENDING', NULL, true),
  ('1210', 'Input CGST', 'ASSET', 'Input GST', 'INPUT_CGST', NULL, true),
  ('1220', 'Input SGST', 'ASSET', 'Input GST', 'INPUT_SGST', NULL, true),
  ('1230', 'Input IGST', 'ASSET', 'Input GST', 'INPUT_IGST', NULL, true),
  ('1240', 'GST on undispatched invoices', 'ASSET', 'Input GST', 'GST_UNDISPATCHED', NULL, true),
  ('1300', 'Closing stock', 'ASSET', 'Inventory', 'CLOSING_STOCK', NULL, false),
  ('1400', 'Logistics claims', 'ASSET', 'Receivables', 'LOGISTICS_CLAIMS', NULL, false),
  ('1410', 'Other receivables', 'ASSET', 'Receivables', 'OTHER_RECEIVABLES', NULL, false),
  ('1900', 'Branch transfer', 'ASSET', 'Other current assets', 'BRANCH_TRANSFER', NULL, true),
  ('2010', 'Customer advances', 'LIABILITY', 'Customer money', 'CUSTOMER_ADVANCES', NULL, false),
  ('2020', 'Customer wallets', 'LIABILITY', 'Customer money', 'CUSTOMER_WALLETS', NULL, false),
  ('2030', 'Reward points liability', 'LIABILITY', 'Customer money', 'POINTS_LIABILITY', NULL, false),
  ('2100', 'Vendor payable, not due', 'LIABILITY', 'Payables', 'VENDOR_NOT_DUE', 'VENDOR', false),
  ('2110', 'Vendor payable, due', 'LIABILITY', 'Payables', 'VENDOR_DUE', 'VENDOR', false),
  ('2120', 'Supplier payable', 'LIABILITY', 'Payables', 'SUPPLIER_PAYABLE', 'SUPPLIER', false),
  ('2130', 'Service provider payable', 'LIABILITY', 'Payables', 'PROVIDER_PAYABLE', 'PROVIDER', false),
  ('2140', 'Driver payable', 'LIABILITY', 'Payables', 'DRIVER_PAYABLE', 'DRIVER', false),
  ('2150', 'Expenses payable', 'LIABILITY', 'Payables', 'EXPENSE_PAYABLE', NULL, false),
  ('2200', 'Vendor ad wallet', 'LIABILITY', 'Ad advances', 'AD_WALLET', 'VENDOR', false),
  ('2210', 'Ad advances', 'LIABILITY', 'Ad advances', 'AD_ADVANCES', NULL, false),
  ('2300', 'Output CGST', 'LIABILITY', 'Taxes payable', 'OUTPUT_CGST', NULL, true),
  ('2310', 'Output SGST', 'LIABILITY', 'Taxes payable', 'OUTPUT_SGST', NULL, true),
  ('2320', 'Output IGST', 'LIABILITY', 'Taxes payable', 'OUTPUT_IGST', NULL, true),
  ('2330', 'Reverse-charge GST payable', 'LIABILITY', 'Taxes payable', 'RCM_PAYABLE', NULL, true),
  ('2400', 'TDS payable', 'LIABILITY', 'Taxes payable', 'TDS_PAYABLE', NULL, false),
  ('3010', 'Share capital', 'EQUITY', 'Equity', 'SHARE_CAPITAL', NULL, false),
  ('3020', 'Retained earnings', 'EQUITY', 'Equity', 'RETAINED_EARNINGS', NULL, false),
  ('4010', 'Sales', 'INCOME', 'Revenue', 'SALES', NULL, false),
  ('4020', 'Sales returns', 'INCOME', 'Revenue', 'SALES_RETURNS', NULL, false),
  ('4100', 'Delivery income', 'INCOME', 'Revenue', 'DELIVERY_INCOME', NULL, false),
  ('4110', 'Failed-delivery income', 'INCOME', 'Revenue', 'FAILED_DELIVERY_INCOME', NULL, false),
  ('4200', 'Service income', 'INCOME', 'Revenue', 'SERVICE_INCOME', NULL, false),
  ('4300', 'Advertising income', 'INCOME', 'Revenue', 'AD_INCOME', NULL, false),
  ('4400', 'Stock loss recovered', 'INCOME', 'Other income', 'LOSS_RECOVERED', NULL, false),
  ('4410', 'Freight recovered', 'INCOME', 'Other income', 'FREIGHT_RECOVERED', NULL, false),
  ('4900', 'Other income', 'INCOME', 'Other income', 'OTHER_INCOME', NULL, false),
  ('5010', 'Cost of consignment sales', 'EXPENSE', 'Cost of sales', 'CONSIGNMENT_COST', NULL, false),
  ('5020', 'Purchases', 'EXPENSE', 'Cost of sales', 'PURCHASES', NULL, false),
  ('5030', 'Cost of goods sold', 'EXPENSE', 'Cost of sales', 'COGS', NULL, false),
  ('5040', 'Cost of services', 'EXPENSE', 'Cost of sales', 'SERVICE_COST', NULL, false),
  ('5100', 'Stock loss', 'EXPENSE', 'Cost of sales', 'STOCK_LOSS', NULL, false),
  ('5200', 'Delivery cost', 'EXPENSE', 'Operating expenses', 'DELIVERY_COST', NULL, false),
  ('5300', 'Gateway charges', 'EXPENSE', 'Operating expenses', 'GATEWAY_CHARGES', NULL, false),
  ('5400', 'Rewards expense', 'EXPENSE', 'Operating expenses', 'REWARDS_EXPENSE', NULL, false),
  ('5500', 'Tax interest and late fees', 'EXPENSE', 'Operating expenses', 'TAX_INTEREST', NULL, false),
  ('5600', 'Round-off', 'EXPENSE', 'Operating expenses', 'ROUND_OFF', NULL, false),
  ('6010', 'Rent', 'EXPENSE', 'Operating expenses', 'RENT', NULL, false),
  ('6020', 'Power', 'EXPENSE', 'Operating expenses', 'POWER', NULL, false),
  ('6030', 'Fuel', 'EXPENSE', 'Operating expenses', 'FUEL', NULL, false),
  ('6040', 'Repairs', 'EXPENSE', 'Operating expenses', 'REPAIRS', NULL, false),
  ('6900', 'Other expenses', 'EXPENSE', 'Operating expenses', 'OTHER_EXPENSES', NULL, false)
) AS v(code, name, type, grp, key, party, gst);
