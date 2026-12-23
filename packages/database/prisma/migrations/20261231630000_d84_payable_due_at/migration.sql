-- D-84: a vendor is never paid before delivery. A payable can only enter a payout run once it has a
-- due date. "part" > 0 = the units of the same title event that were not delivered yet.
ALTER TABLE "vendor_payables"
  ADD COLUMN "part" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "shipmentId" UUID,
  ADD COLUMN "dueAt" TIMESTAMP(3);

-- Payables that already exist keep the old behaviour: due when the title passed.
UPDATE "vendor_payables" SET "dueAt" = COALESCE("occurredAt", "createdAt");
