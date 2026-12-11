-- D-76 #74: when a referral went ON_HOLD (the review queue's entry time, for its SLA).
ALTER TABLE "referrals" ADD COLUMN "heldAt" TIMESTAMP(3);

-- A referral still on hold was last changed when it was held.
UPDATE "referrals" SET "heldAt" = "updatedAt" WHERE "status" = 'ON_HOLD';
