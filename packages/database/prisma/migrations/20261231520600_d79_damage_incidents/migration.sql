-- D-79 P7: damage incidents on vendor-owned stock (#98–100, #268–269).
-- CreateTable
CREATE TABLE "warehouse_damage_incidents" (
    "id" UUID NOT NULL,
    "incidentNo" VARCHAR(20) NOT NULL,
    "sourceType" VARCHAR(10) NOT NULL,
    "sourceId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "receivingId" UUID,
    "qty" INTEGER NOT NULL,
    "responsibility" VARCHAR(8) NOT NULL,
    "valuePaise" BIGINT NOT NULL DEFAULT 0,
    "returnFreightPaise" BIGINT NOT NULL DEFAULT 0,
    "destructionFeePaise" BIGINT NOT NULL DEFAULT 0,
    "note" VARCHAR(500),
    "evidence" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" VARCHAR(16) NOT NULL DEFAULT 'AWAITING_ELECTION',
    "election" VARCHAR(8),
    "electionNote" VARCHAR(500),
    "electedBy" UUID,
    "electedAt" TIMESTAMP(3),
    "dispositionId" UUID,
    "dispositionNo" VARCHAR(20),
    "executedBy" UUID,
    "executedAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(500),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_damage_incidents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_damage_incidents_incidentNo_key" ON "warehouse_damage_incidents"("incidentNo");

-- CreateIndex
CREATE INDEX "warehouse_damage_incidents_vendorId_createdAt_id_idx" ON "warehouse_damage_incidents"("vendorId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "warehouse_damage_incidents_warehouseId_status_createdAt_idx" ON "warehouse_damage_incidents"("warehouseId", "status", "createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_damage_incidents_sourceType_sourceId_key" ON "warehouse_damage_incidents"("sourceType", "sourceId");
