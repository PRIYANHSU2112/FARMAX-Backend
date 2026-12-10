-- D-75 P3 packing (Figma 06.06–06.40): pack scans, verified packages, stations, packing materials
-- with per-warehouse stock, an append-only ledger and restock requests.

CREATE TYPE "WmsPackageStatus" AS ENUM ('OPEN', 'VERIFIED', 'ISSUE');
CREATE TYPE "WmsPackMaterialKind" AS ENUM ('CONTAINER', 'CONSUMABLE');
CREATE TYPE "WmsPackMaterialMoveType" AS ENUM ('RECEIVE', 'CONSUME');
CREATE TYPE "WmsPackMaterialRequestStatus" AS ENUM ('OPEN', 'APPROVED', 'REJECTED', 'RECEIVED', 'CANCELLED');

-- Packages of the new flow (older packages: OPEN, never consumed; the old pack route keeps working).
ALTER TABLE "warehouse_packages"
  ADD COLUMN "materialId" UUID,
  ADD COLUMN "lengthCm" DECIMAL(7,1),
  ADD COLUMN "widthCm" DECIMAL(7,1),
  ADD COLUMN "heightCm" DECIMAL(7,1),
  ADD COLUMN "netKg" DECIMAL(10,3),
  ADD COLUMN "status" "WmsPackageStatus" NOT NULL DEFAULT 'OPEN',
  ADD COLUMN "stationId" UUID,
  ADD COLUMN "checks" JSONB,
  ADD COLUMN "photoKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "note" VARCHAR(300),
  ADD COLUMN "verifiedBy" UUID,
  ADD COLUMN "verifiedAt" TIMESTAMP(3),
  ADD COLUMN "issueNote" VARCHAR(300),
  ADD COLUMN "consumedAt" TIMESTAMP(3),
  ADD COLUMN "version" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "warehouse_lot_allocations" ADD COLUMN "packScannedQty" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "warehouse_shipments" ADD COLUMN "packStationId" UUID;

CREATE TABLE "warehouse_pack_stations" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "coldCapable" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" VARCHAR(300),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_pack_stations_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "warehouse_pack_stations_warehouseId_code_key" ON "warehouse_pack_stations"("warehouseId", "code");

CREATE TABLE "warehouse_pack_materials" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "kind" "WmsPackMaterialKind" NOT NULL,
    "packageType" "WmsPackageType",
    "lengthCm" DECIMAL(7,1),
    "widthCm" DECIMAL(7,1),
    "heightCm" DECIMAL(7,1),
    "maxKg" DECIMAL(10,3),
    "tareKg" DECIMAL(10,3),
    "coldCapable" BOOLEAN NOT NULL DEFAULT false,
    "kit" JSONB NOT NULL DEFAULT '[]',
    "uom" VARCHAR(10) NOT NULL DEFAULT 'EA',
    "note" VARCHAR(300),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_pack_materials_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "warehouse_pack_materials_code_key" ON "warehouse_pack_materials"("code");

CREATE TABLE "warehouse_pack_material_stock" (
    "materialId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "onHand" INTEGER NOT NULL DEFAULT 0,
    "minStock" INTEGER NOT NULL DEFAULT 0,
    "reorderQty" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_pack_material_stock_pkey" PRIMARY KEY ("materialId", "warehouseId")
);
CREATE INDEX "warehouse_pack_material_stock_warehouseId_idx" ON "warehouse_pack_material_stock"("warehouseId");

CREATE TABLE "warehouse_pack_material_moves" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "materialId" UUID NOT NULL,
    "type" "WmsPackMaterialMoveType" NOT NULL,
    "qty" INTEGER NOT NULL,
    "balance" INTEGER NOT NULL,
    "shipmentId" UUID,
    "packageId" UUID,
    "requestId" UUID,
    "userId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "warehouse_pack_material_moves_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "warehouse_pack_material_moves_warehouseId_materialId_create_idx" ON "warehouse_pack_material_moves"("warehouseId", "materialId", "createdAt" DESC);
CREATE TRIGGER "warehouse_pack_material_moves_append_only" BEFORE UPDATE OR DELETE ON "warehouse_pack_material_moves"
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_mutation();
CREATE TRIGGER "warehouse_pack_material_moves_no_truncate" BEFORE TRUNCATE ON "warehouse_pack_material_moves"
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_mutation();

CREATE TABLE "warehouse_pack_material_requests" (
    "id" UUID NOT NULL,
    "requestNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "materialId" UUID NOT NULL,
    "qty" INTEGER NOT NULL,
    "receivedQty" INTEGER,
    "status" "WmsPackMaterialRequestStatus" NOT NULL DEFAULT 'OPEN',
    "note" VARCHAR(300),
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(300),
    "receivedBy" UUID,
    "receivedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_pack_material_requests_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "warehouse_pack_material_requests_requestNo_key" ON "warehouse_pack_material_requests"("requestNo");
CREATE INDEX "warehouse_pack_material_requests_warehouseId_status_created_idx" ON "warehouse_pack_material_requests"("warehouseId", "status", "createdAt" DESC);
-- One live (OPEN / APPROVED) restock request per material × warehouse.
CREATE UNIQUE INDEX "warehouse_pack_material_requests_live_key" ON "warehouse_pack_material_requests"("materialId", "warehouseId") WHERE "status" IN ('OPEN', 'APPROVED');
