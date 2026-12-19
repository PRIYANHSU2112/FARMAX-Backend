-- D-80 P1 delivery data: pack size in the order / inventory variant projections, "serves all PINs"
-- on warehouses (+ projections), order-service warehouse read model, logistics warehouse +
-- coverage read models and All-India PIN centroids.

-- AlterTable
ALTER TABLE "order_variant_projections"
  ADD COLUMN "weightGrams" INTEGER,
  ADD COLUMN "lengthMm" INTEGER,
  ADD COLUMN "widthMm" INTEGER,
  ADD COLUMN "heightMm" INTEGER;

-- AlterTable
ALTER TABLE "inventory_variant_projections"
  ADD COLUMN "lengthMm" INTEGER,
  ADD COLUMN "widthMm" INTEGER,
  ADD COLUMN "heightMm" INTEGER;

-- AlterTable
ALTER TABLE "warehouse_warehouses"
  ADD COLUMN "servesAllPins" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "allPinsPriority" INTEGER NOT NULL DEFAULT 900;

-- AlterTable
ALTER TABLE "inventory_warehouses"
  ADD COLUMN "servesAllPins" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "allPinsPriority" INTEGER NOT NULL DEFAULT 900,
  ADD COLUMN "gstin" VARCHAR(15);

-- CreateTable
CREATE TABLE "order_warehouses" (
    "warehouseId" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "type" VARCHAR(10) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "stateCode" CHAR(2) NOT NULL,
    "gstin" VARCHAR(15),
    "pinCode" CHAR(6) NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "hasColdChain" BOOLEAN NOT NULL DEFAULT false,
    "servesAllPins" BOOLEAN NOT NULL DEFAULT false,
    "allPinsPriority" INTEGER NOT NULL DEFAULT 900,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "sourceVersion" INTEGER NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_warehouses_pkey" PRIMARY KEY ("warehouseId")
);

-- CreateIndex
CREATE INDEX "order_warehouses_status_stateCode_idx" ON "order_warehouses"("status", "stateCode");

-- CreateTable
CREATE TABLE "logistics_warehouses" (
    "warehouseId" UUID NOT NULL,
    "code" VARCHAR(20) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "type" VARCHAR(10) NOT NULL,
    "status" VARCHAR(10) NOT NULL,
    "stateCode" CHAR(2) NOT NULL,
    "district" VARCHAR(80),
    "pinCode" CHAR(6) NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "hasColdChain" BOOLEAN NOT NULL DEFAULT false,
    "servesAllPins" BOOLEAN NOT NULL DEFAULT false,
    "allPinsPriority" INTEGER NOT NULL DEFAULT 900,
    "sourceVersion" INTEGER NOT NULL,
    "coverageVersion" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_warehouses_pkey" PRIMARY KEY ("warehouseId")
);

-- CreateTable
CREATE TABLE "logistics_warehouse_coverage" (
    "warehouseId" UUID NOT NULL,
    "pinCode" CHAR(6) NOT NULL,
    "priority" INTEGER NOT NULL,

    CONSTRAINT "logistics_warehouse_coverage_pkey" PRIMARY KEY ("warehouseId","pinCode")
);

-- CreateIndex
CREATE INDEX "logistics_warehouse_coverage_pinCode_idx" ON "logistics_warehouse_coverage"("pinCode");

-- CreateTable
CREATE TABLE "logistics_pincode_geo" (
    "pinCode" CHAR(6) NOT NULL,
    "latitude" DECIMAL(9,6),
    "longitude" DECIMAL(9,6),
    "district" VARCHAR(80),
    "stateCode" CHAR(2),
    "source" VARCHAR(10) NOT NULL DEFAULT 'IMPORT',
    "updatedBy" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "logistics_pincode_geo_pkey" PRIMARY KEY ("pinCode"),
    CONSTRAINT "logistics_pincode_geo_source_check" CHECK ("source" IN ('IMPORT', 'ADMIN'))
);

-- CreateIndex
CREATE INDEX "logistics_pincode_geo_district_idx" ON "logistics_pincode_geo"("district");
