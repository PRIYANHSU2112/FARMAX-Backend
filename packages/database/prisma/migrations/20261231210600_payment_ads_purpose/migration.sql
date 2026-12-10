-- D-73 ads-service payments. New enum values get their OWN migration: Postgres cannot use a value
-- in the transaction that added it (the CHECKs in 20261231210700_ads_bookings_money use them).
ALTER TYPE "PaymentPurpose" ADD VALUE 'ADS';
ALTER TYPE "PaymentReferenceType" ADD VALUE 'AD_BOOKING';
ALTER TYPE "PaymentReferenceType" ADD VALUE 'AD_TOPUP';
ALTER TYPE "RefundStatus" ADD VALUE 'CLOSED';
