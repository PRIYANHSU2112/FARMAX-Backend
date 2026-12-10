-- D-74 W6: a vendor CN voided before any stock moved keeps its row for history.
ALTER TABLE "warehouse_receipts" ADD COLUMN "voidedAt" TIMESTAMP(3),
ADD COLUMN "voidedBy" UUID,
ADD COLUMN "voidReason" VARCHAR(500);
