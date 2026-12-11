-- D-76 P5: COA copy ordering (certSeq), K3 snapshot on the shipment, vendor and stock-out facts.
ALTER TABLE "warehouse_batches" ADD COLUMN "certSeq" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "warehouse_shipments" ADD COLUMN "coaComplete" BOOLEAN;

CREATE TABLE "warehouse_vendor_month_facts" (
    "vendorId" UUID NOT NULL,
    "month" DATE NOT NULL,
    "units" INTEGER NOT NULL,
    "gmv" DECIMAL(16,2) NOT NULL,
    "firstAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_vendor_month_facts_pkey" PRIMARY KEY ("vendorId","month")
);
CREATE INDEX "warehouse_vendor_month_facts_month_idx" ON "warehouse_vendor_month_facts"("month");

CREATE TABLE "warehouse_stockout_days" (
    "day" DATE NOT NULL,
    "warehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,

    CONSTRAINT "warehouse_stockout_days_pkey" PRIMARY KEY ("day","warehouseId","variantId")
);

-- K3 for consignments delivered before this release: from the current certificate copy.
UPDATE "warehouse_shipments" s SET "coaComplete" = x."ok"
FROM (
  SELECT a."shipmentId", bool_and(b."certificateStatus" = 'VALID') AS "ok"
  FROM "warehouse_lot_allocations" a
  JOIN "warehouse_batches" b ON b."id" = a."batchId"
  JOIN "warehouse_quality_policies" p ON p."variantId" = b."variantId" AND p."isActive"
  WHERE a."status" <> 'RELEASED' AND a."pickedQty" > 0
  GROUP BY a."shipmentId"
) x
WHERE s."id" = x."shipmentId" AND s."deliveredAt" IS NOT NULL;
