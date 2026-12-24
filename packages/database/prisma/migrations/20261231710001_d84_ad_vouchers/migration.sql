-- D-84: GST at the ad wallet top-up (receipt / refund vouchers), GST already paid inside the wallet cash.
ALTER TABLE "ad_adjustments" ADD COLUMN "taxPaise" BIGINT NOT NULL DEFAULT 0;

ALTER TABLE "ad_invoices" ADD COLUMN "adjustmentId" UUID,
ADD COLUMN "advanceTaxPaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN "paymentId" UUID,
ALTER COLUMN "bookingId" DROP NOT NULL;

ALTER TABLE "ad_wallet_entries" ADD COLUMN "taxPaise" BIGINT NOT NULL DEFAULT 0;

ALTER TABLE "ad_wallets" ADD COLUMN "taxPaidPaise" BIGINT NOT NULL DEFAULT 0;

-- The GST already paid is always a part of the cash.
ALTER TABLE "ad_wallets" DROP CONSTRAINT "ad_wallets_balance_chk";
ALTER TABLE "ad_wallets" ADD CONSTRAINT "ad_wallets_balance_chk"
  CHECK ("cashPaise" >= 0 AND "bonusPaise" >= 0 AND "taxPaidPaise" BETWEEN 0 AND "cashPaise");
ALTER TABLE "ad_adjustments" ADD CONSTRAINT "ad_adjustments_tax_chk"
  CHECK ("taxPaise" BETWEEN 0 AND "amountPaise");
-- Vouchers hang on a top-up or a wallet refund, invoices and credit notes on a booking.
ALTER TABLE "ad_invoices" DROP CONSTRAINT "ad_invoices_money_chk";
ALTER TABLE "ad_invoices" ADD CONSTRAINT "ad_invoices_money_chk" CHECK (
  "subtotalPaise" >= 0 AND "discountPaise" >= 0 AND "taxablePaise" >= 0 AND "cgstPaise" >= 0
  AND "sgstPaise" >= 0 AND "igstPaise" >= 0
  AND "totalPaise" = "taxablePaise" + "cgstPaise" + "sgstPaise" + "igstPaise"
  AND "creditedPaise" BETWEEN 0 AND "totalPaise"
  AND "advanceTaxPaise" BETWEEN 0 AND "totalPaise"
  AND (("kind" = 'INVOICE' AND "bookingId" IS NOT NULL AND "invoiceId" IS NULL)
    OR ("kind" = 'CREDIT_NOTE' AND "bookingId" IS NOT NULL AND "invoiceId" IS NOT NULL AND "creditedPaise" = 0)
    OR ("kind" = 'RECEIPT_VOUCHER' AND "paymentId" IS NOT NULL AND "creditedPaise" = 0)
    OR ("kind" = 'REFUND_VOUCHER' AND "adjustmentId" IS NOT NULL AND "creditedPaise" = 0))
);
