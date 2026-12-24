-- D-84 step 4: who bears a returned / lost unit, vendor-return challans, six months from the challan date.
ALTER TABLE "vendor_payables" ADD COLUMN "borneBy" VARCHAR(10);

ALTER TABLE "warehouse_returns" ADD COLUMN "reasonCode" VARCHAR(30);

ALTER TABLE "warehouse_stock_positions" ADD COLUMN "challanDate" DATE;

ALTER TABLE "warehouse_title_events" ADD COLUMN "borneBy" VARCHAR(10);

ALTER TABLE "warehouse_vendor_return_lines" ADD COLUMN "ownerType" "WmsOwnerType";

ALTER TABLE "warehouse_vendor_returns" ADD COLUMN "challanAt" TIMESTAMP(3),
ADD COLUMN "challanNo" VARCHAR(20);

CREATE TABLE "warehouse_loss_cases" (
    "id" UUID NOT NULL,
    "caseNo" VARCHAR(20) NOT NULL,
    "shipmentId" UUID NOT NULL,
    "shipmentNo" VARCHAR(20) NOT NULL,
    "orderId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'OPEN',
    "lines" JSONB NOT NULL,
    "units" INTEGER NOT NULL,
    "valuePaise" BIGINT NOT NULL,
    "borneBy" VARCHAR(10),
    "reason" VARCHAR(500),
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "submittedBy" UUID,
    "submittedAt" TIMESTAMP(3),
    "approvalTier" SMALLINT,
    "requiredPermission" VARCHAR(60),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_loss_cases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "warehouse_loss_cases_caseNo_key" ON "warehouse_loss_cases"("caseNo");

CREATE UNIQUE INDEX "warehouse_loss_cases_shipmentId_key" ON "warehouse_loss_cases"("shipmentId");

CREATE INDEX "warehouse_loss_cases_warehouseId_status_createdAt_id_idx" ON "warehouse_loss_cases"("warehouseId", "status", "createdAt" DESC, "id");

CREATE INDEX "warehouse_loss_cases_status_createdAt_id_idx" ON "warehouse_loss_cases"("status", "createdAt" DESC, "id");

-- Vendor-owned stock already here: the six months start on the vendor's delivery challan (GST
-- section 31(7)); goods received without one count from the day of receipt.
UPDATE "warehouse_stock_positions" p
SET "challanDate" = COALESCE(c."day", (p."firstReceivedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date)
FROM "warehouse_stock_positions" q
LEFT JOIN (
  SELECT rl."batchId", r."vendorId", min(r."challanDate") AS "day"
  FROM "warehouse_receivings" r
  JOIN "warehouse_receipts" c ON c."receivingId" = r."id" AND c."voidedAt" IS NULL
  JOIN "warehouse_receipt_lines" rl ON rl."receiptId" = c."id"
  WHERE r."challanDate" IS NOT NULL AND r."vendorId" IS NOT NULL
  GROUP BY 1, 2
) c ON c."batchId" = q."batchId" AND c."vendorId" = q."vendorId"
WHERE p."id" = q."id" AND p."ownerType" IN ('SOR', 'JIT');
