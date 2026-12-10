-- D-74 Phase 0 foundations: projection facts (MRP, GST, dimensions, selling price), accounting stock
-- (pending GRN / rejected unposted), batch quality state, unit label status, adjustment approval
-- tier, bin / zone fields, bin exceptions, approval matrix, bin freezes. Indexes on EXISTING tables
-- are separate CONCURRENTLY migrations (230110…230140).

-- Variant projection
ALTER TABLE "warehouse_variant_projection" ADD COLUMN "barcode" VARCHAR(64),
ADD COLUMN "gstRate" DECIMAL(5,2),
ADD COLUMN "heightMm" INTEGER,
ADD COLUMN "hsnCode" VARCHAR(10),
ADD COLUMN "lengthMm" INTEGER,
ADD COLUMN "manufacturerName" VARCHAR(200),
ADD COLUMN "mrp" DECIMAL(14,2),
ADD COLUMN "priceSequence" BIGINT NOT NULL DEFAULT -1,
ADD COLUMN "sellingPrice" DECIMAL(14,2),
ADD COLUMN "widthMm" INTEGER;

-- Batches: quality-service state (null = no event yet → never auto-released)
ALTER TABLE "warehouse_batches" ADD COLUMN "qualityState" VARCHAR(12),
ADD COLUMN "qualityStateVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "warehouse_batches" ADD CONSTRAINT "warehouse_batches_quality_state_check"
  CHECK ("qualityState" IS NULL OR "qualityState" IN ('PENDING', 'RELEASED', 'QUARANTINED', 'RECALLED'));

-- Bins / zones (maxUnits null = no unit limit; existing rows become STORAGE)
ALTER TABLE "warehouse_bins" ADD COLUMN "binType" VARCHAR(12) NOT NULL DEFAULT 'STORAGE',
ADD COLUMN "fixedVariantId" UUID,
ADD COLUMN "level" SMALLINT,
ADD COLUMN "maxQty" INTEGER,
ADD COLUMN "maxUnits" INTEGER,
ADD COLUMN "minQty" INTEGER,
ADD COLUMN "position" SMALLINT,
ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "warehouse_bins" ADD CONSTRAINT "warehouse_bins_d74_check" CHECK (
  "binType" IN ('STORAGE', 'PICK_FACE', 'STAGING', 'QUARANTINE')
  AND ("maxUnits" IS NULL OR "maxUnits" > 0)
  AND ("minQty" IS NULL OR "minQty" >= 0)
  AND ("maxQty" IS NULL OR ("maxQty" > 0 AND ("minQty" IS NULL OR "maxQty" >= "minQty"))));
ALTER TABLE "warehouse_zones" ADD COLUMN "purpose" VARCHAR(12) NOT NULL DEFAULT 'STORAGE';
ALTER TABLE "warehouse_zones" ADD CONSTRAINT "warehouse_zones_purpose_check"
  CHECK ("purpose" IN ('STORAGE', 'QUARANTINE'));

-- Exceptions on a bin
ALTER TABLE "warehouse_exceptions" ADD COLUMN "binId" UUID;

-- Receipts: accounting stock (existing receipts count as posted: both 0)
ALTER TABLE "warehouse_receipts" ADD COLUMN "receivingId" UUID;
ALTER TABLE "warehouse_receipt_lines" ADD COLUMN "pendingGrnQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "rejectedUnpostedQty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "warehouse_receipt_lines" ADD CONSTRAINT "warehouse_receipt_lines_unposted_check"
  CHECK ("pendingGrnQty" >= 0 AND "rejectedUnpostedQty" >= 0 AND "pendingGrnQty" + "rejectedUnpostedQty" <= "qty");

-- Adjustments: approval matrix tier (existing PENDING ones → tier 1, inventory.adjust)
ALTER TABLE "warehouse_stock_adjustments" ADD COLUMN "approvalTier" SMALLINT,
ADD COLUMN "countLineIds" UUID[] DEFAULT ARRAY[]::UUID[],
ADD COLUMN "cycleCountId" UUID,
ADD COLUMN "requiredPermission" VARCHAR(60);
UPDATE "warehouse_stock_adjustments" SET "approvalTier" = 1, "requiredPermission" = 'inventory.adjust'
  WHERE "status" = 'PENDING_APPROVAL';

-- Summary: accounting stock + velocity
ALTER TABLE "warehouse_stock_summary" ADD COLUMN "abcClass" VARCHAR(1),
ADD COLUMN "issued30d" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "issued7d" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "issuedPrev7d" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "lastIssuedAt" TIMESTAMP(3),
ADD COLUMN "pendingGrnQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "rejectedUnpostedQty" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "velocityClass" VARCHAR(10);
ALTER TABLE "warehouse_stock_summary" ADD CONSTRAINT "warehouse_stock_summary_unposted_check"
  CHECK ("pendingGrnQty" >= 0 AND "rejectedUnpostedQty" >= 0);

-- Unit QR: label hierarchy and print / scan status (legacy units: printStatus null = not gated)
ALTER TABLE "warehouse_stock_units" ADD COLUMN "labelJobId" UUID,
ADD COLUMN "lastScannedAt" TIMESTAMP(3),
ADD COLUMN "parentCode" VARCHAR(64),
ADD COLUMN "printCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "printStatus" VARCHAR(12),
ADD COLUMN "scanStatus" VARCHAR(12);

-- Approval matrix (code defaults until an admin saves a subject's tiers)
CREATE TABLE "warehouse_approval_rules" (
    "id" UUID NOT NULL,
    "subject" VARCHAR(30) NOT NULL,
    "tier" SMALLINT NOT NULL,
    "minUnits" INTEGER,
    "minPct" DECIMAL(6,2),
    "minValue" DECIMAL(14,2),
    "permission" VARCHAR(60) NOT NULL,
    "label" VARCHAR(80) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedByUserId" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_approval_rules_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "warehouse_approval_rules_check" CHECK ("tier" >= 1
      AND ("minUnits" IS NULL OR "minUnits" > 0) AND ("minPct" IS NULL OR "minPct" > 0)
      AND ("minValue" IS NULL OR "minValue" > 0))
);
CREATE UNIQUE INDEX "warehouse_approval_rules_subject_tier_key" ON "warehouse_approval_rules"("subject", "tier");

-- Bin freezes (one open freeze per bin)
CREATE TABLE "warehouse_bin_freezes" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "binId" UUID NOT NULL,
    "countTaskId" UUID NOT NULL,
    "frozenBy" UUID NOT NULL,
    "frozenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMP(3),
    "releasedBy" UUID,
    "releaseReason" VARCHAR(24),

    CONSTRAINT "warehouse_bin_freezes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "warehouse_bin_freezes_countTaskId_idx" ON "warehouse_bin_freezes"("countTaskId");
CREATE INDEX "warehouse_bin_freezes_warehouseId_releasedAt_idx" ON "warehouse_bin_freezes"("warehouseId", "releasedAt");
CREATE UNIQUE INDEX "warehouse_bin_freezes_one_open_key" ON "warehouse_bin_freezes"("binId") WHERE "releasedAt" IS NULL;

-- Backfill the projection's new facts once from the product tables (same database); events keep
-- them current afterwards.
UPDATE "warehouse_variant_projection" p SET
  "barcode" = v."barcode",
  "hsnCode" = COALESCE(v."hsnCode", pr."hsnCode"),
  "gstRate" = COALESCE(v."gstRate", pr."gstRate"),
  "manufacturerName" = pr."manufacturerName",
  "mrp" = v."mrp",
  "lengthMm" = v."lengthMm",
  "widthMm" = v."widthMm",
  "heightMm" = v."heightMm"
FROM "product_variants" v JOIN "products" pr ON pr."id" = v."productId"
WHERE v."id" = p."variantId";
