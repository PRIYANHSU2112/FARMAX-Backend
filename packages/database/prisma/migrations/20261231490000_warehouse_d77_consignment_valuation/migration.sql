-- AlterTable
ALTER TABLE "warehouse_stock_positions" ADD COLUMN "firstReceivedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "warehouse_ownership_rules" (
    "id" UUID NOT NULL,
    "ruleNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "model" "WmsOwnerType" NOT NULL,
    "titleTrigger" VARCHAR(12) NOT NULL DEFAULT 'FULFILMENT',
    "returnWindowDays" SMALLINT NOT NULL DEFAULT 180,
    "note" VARCHAR(500),
    "status" VARCHAR(16) NOT NULL DEFAULT 'DRAFT',
    "effectiveFrom" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "makerId" UUID NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_ownership_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_title_events" (
    "id" UUID NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "sourceType" VARCHAR(16) NOT NULL,
    "sourceId" UUID NOT NULL,
    "eventKey" VARCHAR(40) NOT NULL,
    "vendorId" UUID NOT NULL,
    "ownerType" "WmsOwnerType" NOT NULL,
    "warehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "shipmentId" UUID,
    "orderId" UUID,
    "orderLineNo" INTEGER,
    "unitPricePaise" BIGINT,
    "listPricePaise" BIGINT,
    "ruleId" UUID,
    "titleTrigger" VARCHAR(12),
    "reversesId" UUID,
    "refNo" VARCHAR(20),
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "reviewRemarks" VARCHAR(500),

    CONSTRAINT "warehouse_title_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_ownership_reviews" (
    "id" UUID NOT NULL,
    "warehouseId" UUID,
    "remarks" VARCHAR(500) NOT NULL,
    "reviewedBy" UUID NOT NULL,
    "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_ownership_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_sor_flags" (
    "warehouseId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "kind" VARCHAR(4) NOT NULL,
    "variantId" UUID NOT NULL,
    "units" INTEGER NOT NULL,
    "windowDays" SMALLINT NOT NULL,
    "rtvId" UUID,
    "flaggedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_sor_flags_pkey" PRIMARY KEY ("warehouseId","batchId","vendorId","kind")
);

-- CreateTable
CREATE TABLE "warehouse_receiving_charges" (
    "id" UUID NOT NULL,
    "receivingId" UUID NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "note" VARCHAR(300),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_receiving_charges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "warehouse_valuation_periods" (
    "period" CHAR(7) NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'DRAFT',
    "method" VARCHAR(4) NOT NULL DEFAULT 'WAC',
    "runAt" TIMESTAMP(3) NOT NULL,
    "runBy" UUID,
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" VARCHAR(500),
    "lockedBy" UUID,
    "lockedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_valuation_periods_pkey" PRIMARY KEY ("period")
);

-- CreateTable
CREATE TABLE "warehouse_valuation_snapshots" (
    "period" CHAR(7) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "inQty" INTEGER NOT NULL DEFAULT 0,
    "inValuePaise" BIGINT NOT NULL DEFAULT 0,
    "wacUnitPaise" BIGINT,
    "wacValuePaise" BIGINT,
    "fifoValuePaise" BIGINT,
    "basisMissingQty" INTEGER NOT NULL DEFAULT 0,
    "costBasis" VARCHAR(8) NOT NULL,

    CONSTRAINT "warehouse_valuation_snapshots_pkey" PRIMARY KEY ("period","warehouseId","variantId")
);

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_ownership_rules_ruleNo_key" ON "warehouse_ownership_rules"("ruleNo");

-- CreateIndex
CREATE INDEX "warehouse_ownership_rules_vendorId_variantId_createdAt_idx" ON "warehouse_ownership_rules"("vendorId", "variantId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_ownership_rules_status_createdAt_id_idx" ON "warehouse_ownership_rules"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "warehouse_title_events_vendorId_occurredAt_id_idx" ON "warehouse_title_events"("vendorId", "occurredAt" DESC, "id");

-- CreateIndex
CREATE INDEX "warehouse_title_events_occurredAt_id_idx" ON "warehouse_title_events"("occurredAt" DESC, "id");

-- CreateIndex
CREATE INDEX "warehouse_title_events_shipmentId_idx" ON "warehouse_title_events"("shipmentId");

-- CreateIndex
CREATE INDEX "warehouse_title_events_batchId_idx" ON "warehouse_title_events"("batchId");

-- CreateIndex
CREATE INDEX "warehouse_title_events_reversesId_idx" ON "warehouse_title_events"("reversesId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_title_events_sourceType_sourceId_eventKey_key" ON "warehouse_title_events"("sourceType", "sourceId", "eventKey");

-- CreateIndex
CREATE INDEX "warehouse_ownership_reviews_reviewedAt_idx" ON "warehouse_ownership_reviews"("reviewedAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_sor_flags_vendorId_flaggedAt_idx" ON "warehouse_sor_flags"("vendorId", "flaggedAt" DESC);

-- CreateIndex
CREATE INDEX "warehouse_receiving_charges_receivingId_idx" ON "warehouse_receiving_charges"("receivingId");

-- CreateIndex
CREATE INDEX "warehouse_valuation_snapshots_warehouseId_variantId_period_idx" ON "warehouse_valuation_snapshots"("warehouseId", "variantId", "period" DESC);


-- firstReceivedAt = the earliest receipt of the same batch × owner × vendor (any warehouse / bin).
UPDATE "warehouse_stock_positions" p SET "firstReceivedAt" = f."first"
FROM (
  SELECT "batchId", "ownerType", "vendorId", MIN("receivedAt") AS "first"
  FROM "warehouse_stock_positions" GROUP BY 1, 2, 3
) f
WHERE f."batchId" = p."batchId" AND f."ownerType" = p."ownerType"
  AND f."vendorId" IS NOT DISTINCT FROM p."vendorId";
ALTER TABLE "warehouse_stock_positions" ALTER COLUMN "firstReceivedAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "warehouse_stock_positions" ALTER COLUMN "firstReceivedAt" SET NOT NULL;

-- One ACTIVE and one open (draft / pending) ownership rule per vendor × SKU.
CREATE UNIQUE INDEX "warehouse_ownership_rules_active_key" ON "warehouse_ownership_rules"("vendorId", "variantId") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "warehouse_ownership_rules_open_key" ON "warehouse_ownership_rules"("vendorId", "variantId") WHERE "status" IN ('DRAFT', 'PENDING_APPROVAL');

-- Attestations are append-only.
CREATE OR REPLACE FUNCTION "warehouse_ownership_reviews_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'warehouse_ownership_reviews is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "warehouse_ownership_reviews_no_change" BEFORE UPDATE OR DELETE ON "warehouse_ownership_reviews"
  FOR EACH ROW EXECUTE FUNCTION "warehouse_ownership_reviews_append_only"();

-- LOSS title events for FarmX-borne SOR / JIT losses posted before this release (P2 claims, P3 write-offs).
INSERT INTO "warehouse_title_events" ("id", "kind", "sourceType", "sourceId", "eventKey", "vendorId", "ownerType",
  "warehouseId", "variantId", "batchId", "qty", "listPricePaise", "refNo", "occurredAt")
SELECT gen_random_uuid(), 'LOSS', 'WRITE_OFF', w."id", 'line:' || l."lineNo", l."vendorId", l."ownerType",
  w."warehouseId", w."variantId", w."batchId", l."qty",
  ROUND(COALESCE(v."sellingPrice", v."mrp") * 100)::bigint, w."woNo", COALESCE(w."postedAt", w."updatedAt")
FROM "warehouse_write_offs" w
JOIN "warehouse_write_off_lines" l ON l."writeOffId" = w."id"
LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = w."variantId"
WHERE w."status" = 'POSTED' AND l."borneBy" = 'FARMX' AND l."ownerType" <> 'FARMX' AND l."vendorId" IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO "warehouse_title_events" ("id", "kind", "sourceType", "sourceId", "eventKey", "vendorId", "ownerType",
  "warehouseId", "variantId", "batchId", "qty", "listPricePaise", "refNo", "occurredAt")
SELECT gen_random_uuid(), 'LOSS', 'TRANSFER_CLAIM', c."id", 'line:' || cl."lineNo", tl."vendorId", tl."ownerType",
  t."destWarehouseId", tl."variantId", tl."batchId", cl."qty",
  ROUND(COALESCE(v."sellingPrice", v."mrp") * 100)::bigint, c."claimNo", COALESCE(c."decidedAt", c."updatedAt")
FROM "warehouse_transfer_claims" c
JOIN "warehouse_transfer_claim_lines" cl ON cl."claimId" = c."id" AND cl."type" = 'SHORT'
JOIN "warehouse_transfers" t ON t."id" = c."transferId"
JOIN "warehouse_transfer_lines" tl ON tl."transferId" = c."transferId" AND tl."lineNo" = cl."lineNo"
LEFT JOIN "warehouse_variant_projection" v ON v."variantId" = tl."variantId"
WHERE c."status" = 'APPROVED' AND tl."ownerType" <> 'FARMX' AND tl."vendorId" IS NOT NULL
ON CONFLICT DO NOTHING;
