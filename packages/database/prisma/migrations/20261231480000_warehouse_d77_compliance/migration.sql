-- D-77 P6 (W20): versioned licence / Rx rules (replace the single-row registry), buyer licence
-- register, compliance review marks, e-way bill register + history.

CREATE TABLE "warehouse_compliance_rule_versions" (
    "id" UUID NOT NULL,
    "ruleKey" VARCHAR(40) NOT NULL,
    "versionNo" INTEGER NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "appliesWhen" JSONB NOT NULL,
    "requiredChecks" "WmsComplianceCheckType"[],
    "legalBasis" VARCHAR(200),
    "periodLimitQty" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(16) NOT NULL DEFAULT 'DRAFT',
    "makerId" UUID,
    "submittedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_compliance_rule_versions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_buyer_licences" (
    "id" UUID NOT NULL,
    "customerUserId" UUID NOT NULL,
    "type" "WmsComplianceCheckType" NOT NULL,
    "licenceNo" VARCHAR(60) NOT NULL,
    "issuerName" VARCHAR(120),
    "validUntil" DATE NOT NULL,
    "mediaKeys" TEXT[],
    "sourceCaseId" UUID NOT NULL,
    "verifiedBy" UUID NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_buyer_licences_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_compliance_reviews" (
    "id" UUID NOT NULL,
    "targetType" VARCHAR(16) NOT NULL,
    "targetId" UUID NOT NULL,
    "warehouseId" UUID,
    "remarks" VARCHAR(500) NOT NULL,
    "reviewedBy" UUID NOT NULL,
    "reviewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_compliance_reviews_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_eway_bills" (
    "id" UUID NOT NULL,
    "ewbNo" VARCHAR(12) NOT NULL,
    "subjectType" VARCHAR(10) NOT NULL,
    "subjectId" UUID NOT NULL,
    "subjectNo" VARCHAR(40) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "valuePaise" BIGINT,
    "vehicleNo" VARCHAR(15),
    "validUntil" TIMESTAMP(3),
    "status" VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_eway_bills_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_eway_events" (
    "id" UUID NOT NULL,
    "ewbId" UUID NOT NULL,
    "kind" VARCHAR(10) NOT NULL,
    "vehicleNo" VARCHAR(15),
    "validUntil" TIMESTAMP(3),
    "remainingKm" INTEGER,
    "currentPlace" VARCHAR(120),
    "reason" VARCHAR(500),
    "by" UUID,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_eway_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "warehouse_compliance_rule_versions_status_ruleKey_effective_idx" ON "warehouse_compliance_rule_versions"("status", "ruleKey", "effectiveFrom" DESC);
--
CREATE UNIQUE INDEX "warehouse_compliance_rule_versions_ruleKey_versionNo_key" ON "warehouse_compliance_rule_versions"("ruleKey", "versionNo");
--
CREATE INDEX "warehouse_buyer_licences_customerUserId_type_validUntil_idx" ON "warehouse_buyer_licences"("customerUserId", "type", "validUntil" DESC);
--
CREATE UNIQUE INDEX "warehouse_buyer_licences_customerUserId_type_licenceNo_key" ON "warehouse_buyer_licences"("customerUserId", "type", "licenceNo");
--
CREATE INDEX "warehouse_compliance_reviews_targetType_targetId_reviewedAt_idx" ON "warehouse_compliance_reviews"("targetType", "targetId", "reviewedAt" DESC);
--
CREATE INDEX "warehouse_eway_bills_warehouseId_createdAt_id_idx" ON "warehouse_eway_bills"("warehouseId", "createdAt" DESC, "id");
--
CREATE INDEX "warehouse_eway_bills_createdAt_id_idx" ON "warehouse_eway_bills"("createdAt" DESC, "id");
--
CREATE INDEX "warehouse_eway_bills_status_validUntil_idx" ON "warehouse_eway_bills"("status", "validUntil");
--
CREATE INDEX "warehouse_eway_events_ewbId_at_idx" ON "warehouse_eway_events"("ewbId", "at");

CREATE UNIQUE INDEX "warehouse_compliance_rule_versions_open_key" ON "warehouse_compliance_rule_versions"("ruleKey")
  WHERE "status" IN ('DRAFT', 'PENDING_APPROVAL');
CREATE UNIQUE INDEX "warehouse_eway_bills_active_subject_key" ON "warehouse_eway_bills"("subjectType", "subjectId")
  WHERE "status" = 'ACTIVE';

-- Every existing rule becomes version 1, in force since before any order (same behaviour as today).
INSERT INTO "warehouse_compliance_rule_versions"
  ("id", "ruleKey", "versionNo", "name", "appliesWhen", "requiredChecks", "legalBasis", "periodLimitQty",
   "isActive", "effectiveFrom", "status", "makerId", "decidedBy", "decidedAt", "createdAt", "updatedAt")
SELECT gen_random_uuid(), "key", 1, "name", "appliesWhen", "requiredChecks", "legalBasis", "periodLimitQty",
       "isActive", TIMESTAMP '2000-01-01', 'APPROVED', "updatedBy", "updatedBy", "updatedAt", "updatedAt", "updatedAt"
FROM "warehouse_compliance_rules";

DROP TABLE "warehouse_compliance_rules";

-- E-way bills already entered: shipment documents, transfer documents, dispatched returns to vendor.
INSERT INTO "warehouse_eway_bills"
  ("id", "ewbNo", "subjectType", "subjectId", "subjectNo", "warehouseId", "validUntil", "createdBy", "createdAt")
SELECT gen_random_uuid(), left(d."refNo", 12), 'SHIPMENT', d."shipmentId", s."shipmentNo", d."warehouseId",
       d."validUntil", d."createdBy", d."createdAt"
FROM "warehouse_shipment_documents" d JOIN "warehouse_shipments" s ON s."id" = d."shipmentId"
WHERE d."docType" = 'EWAY_BILL' AND d."status" = 'ACTIVE'
ON CONFLICT DO NOTHING;

INSERT INTO "warehouse_eway_bills"
  ("id", "ewbNo", "subjectType", "subjectId", "subjectNo", "warehouseId", "valuePaise", "createdBy", "createdAt")
SELECT gen_random_uuid(), d."ewayNo", 'TRANSFER', d."id", d."docNo", t."sourceWarehouseId",
       d."valuePaise" + d."taxPaise", d."issuedBy", d."issuedAt"
FROM "warehouse_transfer_docs" d JOIN "warehouse_transfers" t ON t."id" = d."transferId"
WHERE d."ewayNo" IS NOT NULL AND d."status" = 'ISSUED'
ON CONFLICT DO NOTHING;

INSERT INTO "warehouse_eway_bills"
  ("id", "ewbNo", "subjectType", "subjectId", "subjectNo", "warehouseId", "valuePaise", "createdBy", "createdAt")
SELECT gen_random_uuid(), r."ewayNo", 'RTV', r."id", r."rtvNo", r."warehouseId", r."valuePaise",
       r."dispatchedBy", coalesce(r."dispatchedAt", r."createdAt")
FROM "warehouse_vendor_returns" r
WHERE r."ewayNo" IS NOT NULL
ON CONFLICT DO NOTHING;

INSERT INTO "warehouse_eway_events" ("id", "ewbId", "kind", "validUntil", "by", "at")
SELECT gen_random_uuid(), "id", 'RECORDED', "validUntil", "createdBy", "createdAt" FROM "warehouse_eway_bills";
