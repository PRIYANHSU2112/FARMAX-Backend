-- D-80 P5: warehouse choice by delivery cost. inventory-service and warehouse-service keep their own
-- copy of the published rates and lanes; a reservation keeps its planned shipments; a shipment keeps
-- FarmX's estimated delivery cost. Run `lanes:rebuild -- --resend` (logistics) once after deploy.
ALTER TABLE "inventory_warehouses" ADD COLUMN "completeLaneVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "warehouse_warehouses" ADD COLUMN "completeLaneVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "inventory_reservations" ADD COLUMN "plannedShipments" JSONB;
ALTER TABLE "warehouse_shipments" ADD COLUMN "estimatedCostPaise" INTEGER, ADD COLUMN "roadKm" DECIMAL(7,1);

CREATE TABLE "inventory_delivery_rates" (
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "inventory_delivery_rates_pkey" PRIMARY KEY ("version")
);
CREATE TABLE "inventory_delivery_lanes" (
    "warehouseId" UUID NOT NULL,
    "pinCode" CHAR(6) NOT NULL,
    "roadKm" DECIMAL(7,1) NOT NULL,
    "deliveryDays" INTEGER NOT NULL,
    "outOfRoutePaise" INTEGER NOT NULL DEFAULT 0,
    "estimated" BOOLEAN NOT NULL DEFAULT false,
    "laneVersion" INTEGER NOT NULL,
    CONSTRAINT "inventory_delivery_lanes_pkey" PRIMARY KEY ("warehouseId", "pinCode")
);
CREATE INDEX "inventory_delivery_lanes_pinCode_idx" ON "inventory_delivery_lanes"("pinCode");
CREATE TABLE "inventory_delivery_lane_chunks" (
    "warehouseId" UUID NOT NULL,
    "laneVersion" INTEGER NOT NULL,
    "chunk" INTEGER NOT NULL,
    "of" INTEGER NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "inventory_delivery_lane_chunks_pkey" PRIMARY KEY ("warehouseId", "laneVersion", "chunk")
);

CREATE TABLE "warehouse_delivery_rates" (
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "warehouse_delivery_rates_pkey" PRIMARY KEY ("version")
);
CREATE TABLE "warehouse_delivery_lanes" (
    "warehouseId" UUID NOT NULL,
    "pinCode" CHAR(6) NOT NULL,
    "roadKm" DECIMAL(7,1) NOT NULL,
    "deliveryDays" INTEGER NOT NULL,
    "outOfRoutePaise" INTEGER NOT NULL DEFAULT 0,
    "estimated" BOOLEAN NOT NULL DEFAULT false,
    "laneVersion" INTEGER NOT NULL,
    CONSTRAINT "warehouse_delivery_lanes_pkey" PRIMARY KEY ("warehouseId", "pinCode")
);
CREATE INDEX "warehouse_delivery_lanes_pinCode_idx" ON "warehouse_delivery_lanes"("pinCode");
CREATE TABLE "warehouse_delivery_lane_chunks" (
    "warehouseId" UUID NOT NULL,
    "laneVersion" INTEGER NOT NULL,
    "chunk" INTEGER NOT NULL,
    "of" INTEGER NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "warehouse_delivery_lane_chunks_pkey" PRIMARY KEY ("warehouseId", "laneVersion", "chunk")
);
