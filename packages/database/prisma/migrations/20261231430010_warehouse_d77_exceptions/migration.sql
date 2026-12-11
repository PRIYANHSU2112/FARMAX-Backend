-- D-77 W15: investigation / approval / escalation columns, links and SLA rules.
ALTER TABLE "warehouse_exceptions"
  ADD COLUMN "vendorId" UUID,
  ADD COLUMN "rootCauseCode" VARCHAR(40),
  ADD COLUMN "correctiveAction" VARCHAR(1000),
  ADD COLUMN "inventoryImpactQty" INTEGER,
  ADD COLUMN "costImpactPaise" BIGINT,
  ADD COLUMN "investigatedBy" UUID,
  ADD COLUMN "investigatedAt" TIMESTAMP(3),
  ADD COLUMN "approvedBy" UUID,
  ADD COLUMN "approvedAt" TIMESTAMP(3),
  ADD COLUMN "escalationLevel" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "escalatedAt" TIMESTAMP(3);

CREATE TABLE "warehouse_exception_links" (
    "exceptionId" UUID NOT NULL,
    "refType" VARCHAR(30) NOT NULL,
    "refId" VARCHAR(60) NOT NULL,
    "label" VARCHAR(120),

    CONSTRAINT "warehouse_exception_links_pkey" PRIMARY KEY ("exceptionId","refType","refId")
);
CREATE INDEX "warehouse_exception_links_refType_refId_idx" ON "warehouse_exception_links"("refType", "refId");

CREATE TABLE "warehouse_exception_rules" (
    "type" "WmsExceptionType" NOT NULL,
    "severity" "WmsSeverity" NOT NULL,
    "ownerPermission" VARCHAR(60) NOT NULL,
    "slaMinutes" INTEGER NOT NULL,
    "escalationPermission" VARCHAR(60) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_exception_rules_pkey" PRIMARY KEY ("type","severity")
);
