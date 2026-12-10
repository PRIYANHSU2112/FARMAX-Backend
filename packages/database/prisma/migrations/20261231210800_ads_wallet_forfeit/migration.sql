-- D-73: the bonus forfeited when an advertiser is closed has no booking, payment, invoice or
-- money request behind it (the advertiser closure is audited instead).
ALTER TABLE "ad_wallet_entries" DROP CONSTRAINT "ad_wallet_entries_ref_chk";
ALTER TABLE "ad_wallet_entries" ADD CONSTRAINT "ad_wallet_entries_ref_chk" CHECK (
  "amountPaise" <> 0 AND "cashAfterPaise" >= 0 AND "bonusAfterPaise" >= 0
  AND ("bookingId" IS NOT NULL OR "paymentId" IS NOT NULL OR "invoiceId" IS NOT NULL
    OR "adjustmentId" IS NOT NULL OR "kind" = 'BONUS_FORFEITED')
);
