-- D-73: a make-good is a linked booking of zero-fare slot-days (seats taken, nothing billed).
ALTER TABLE "ad_booking_days" DROP CONSTRAINT "ad_booking_days_money_chk";
ALTER TABLE "ad_booking_days" ADD CONSTRAINT "ad_booking_days_money_chk"
  CHECK ("farePaise" >= 0 AND "discountPaise" BETWEEN 0 AND "farePaise") NOT VALID;
ALTER TABLE "ad_booking_days" VALIDATE CONSTRAINT "ad_booking_days_money_chk";
