-- D-80 P3 delivery fee engine (logistics): vehicle types + costs, buyer rate cards, courier zones,
-- bulk card, settings, fuel prices, built lanes + admin overrides, maker-checker publishes.

-- AlterTable
ALTER TABLE "logistics_warehouses"
  ADD COLUMN "laneVersion" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "lanesDirtyAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "logistics_vehicle_types" (
    "id" UUID NOT NULL,
    "code" VARCHAR(30) NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "maxGrams" INTEGER NOT NULL CHECK ("maxGrams" > 0),
    "maxKm" INTEGER CHECK ("maxKm" > 0),
    "coldCapable" BOOLEAN NOT NULL DEFAULT false,
    "isCourier" BOOLEAN NOT NULL DEFAULT false,
    "status" VARCHAR(10) NOT NULL DEFAULT 'ACTIVE' CHECK ("status" IN ('ACTIVE', 'PAUSED')),
    "warehouseIds" UUID[] DEFAULT ARRAY[]::UUID[],
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "logistics_vehicle_types_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "logistics_vehicle_types_code_key" ON "logistics_vehicle_types"("code");

-- CreateTable
CREATE TABLE "logistics_vehicle_type_costs" (
    "id" UUID NOT NULL,
    "vehicleTypeId" UUID NOT NULL,
    "warehouseId" UUID,
    "perKmPaise" INTEGER NOT NULL CHECK ("perKmPaise" >= 0),
    "driverPaise" INTEGER NOT NULL CHECK ("driverPaise" >= 0),
    "helperPaise" INTEGER NOT NULL CHECK ("helperPaise" >= 0),
    "tollsPaise" INTEGER NOT NULL CHECK ("tollsPaise" >= 0),
    "routeKm" INTEGER NOT NULL CHECK ("routeKm" > 0),
    "drops" INTEGER NOT NULL CHECK ("drops" > 0),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "logistics_vehicle_type_costs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "logistics_vehicle_type_costs_vehicleTypeId_idx" ON "logistics_vehicle_type_costs"("vehicleTypeId");
-- One cost row per (vehicle type, warehouse or all).
CREATE UNIQUE INDEX "logistics_vehicle_type_costs_scope_key" ON "logistics_vehicle_type_costs"("vehicleTypeId", "warehouseId") NULLS NOT DISTINCT;

-- CreateTable
CREATE TABLE "logistics_delivery_rate_cards" (
    "id" UUID NOT NULL,
    "vehicleTypeId" UUID NOT NULL,
    "warehouseId" UUID,
    "kind" VARCHAR(6) NOT NULL CHECK ("kind" IN ('NORMAL', 'COLD')),
    "basePaise" INTEGER NOT NULL CHECK ("basePaise" >= 0),
    "includedGrams" INTEGER NOT NULL CHECK ("includedGrams" >= 0),
    "perKmPaise" INTEGER NOT NULL CHECK ("perKmPaise" >= 0),
    "routeShareBp" INTEGER NOT NULL CHECK ("routeShareBp" BETWEEN 0 AND 10000),
    "perExtraKgPaise" INTEGER NOT NULL CHECK ("perExtraKgPaise" >= 0),
    "distanceBands" JSONB NOT NULL DEFAULT '[]',
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "logistics_delivery_rate_cards_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "logistics_delivery_rate_cards_vehicleTypeId_idx" ON "logistics_delivery_rate_cards"("vehicleTypeId");
CREATE UNIQUE INDEX "logistics_delivery_rate_cards_scope_key" ON "logistics_delivery_rate_cards"("vehicleTypeId", "warehouseId", "kind") NULLS NOT DISTINCT;

-- CreateTable
CREATE TABLE "logistics_courier_zones" (
    "id" UUID NOT NULL,
    "upToKm" INTEGER CHECK ("upToKm" > 0),
    "bands" JSONB NOT NULL,
    "extraChargePaise" INTEGER NOT NULL CHECK ("extraChargePaise" >= 0),
    "extraCostPaise" INTEGER NOT NULL CHECK ("extraCostPaise" >= 0),
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "logistics_courier_zones_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "logistics_courier_zones_upToKm_key" ON "logistics_courier_zones"("upToKm") NULLS NOT DISTINCT;

-- CreateTable
CREATE TABLE "logistics_bulk_rates" (
    "id" UUID NOT NULL,
    "warehouseId" UUID,
    "upToKm" INTEGER CHECK ("upToKm" > 0),
    "perTonnePaise" INTEGER NOT NULL CHECK ("perTonnePaise" >= 0),
    "minPaise" INTEGER NOT NULL CHECK ("minPaise" >= 0),
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "logistics_bulk_rates_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "logistics_bulk_rates_scope_key" ON "logistics_bulk_rates"("warehouseId", "upToKm") NULLS NOT DISTINCT;

-- CreateTable
CREATE TABLE "logistics_delivery_settings" (
    "id" SMALLINT NOT NULL DEFAULT 1 CHECK ("id" = 1),
    "minFeePaise" INTEGER NOT NULL DEFAULT 4900 CHECK ("minFeePaise" >= 0),
    "volumetricDivisor" INTEGER NOT NULL DEFAULT 5000000 CHECK ("volumetricDivisor" > 0),
    "bulkKg" INTEGER NOT NULL DEFAULT 5000 CHECK ("bulkKg" > 0),
    "defaultGrams" INTEGER NOT NULL DEFAULT 1000 CHECK ("defaultGrams" > 0),
    "defaultGramsByCategory" JSONB NOT NULL DEFAULT '{}',
    "fuelBasePaise" INTEGER NOT NULL DEFAULT 9000 CHECK ("fuelBasePaise" > 0),
    "fuelStepPaise" INTEGER NOT NULL DEFAULT 300 CHECK ("fuelStepPaise" > 0),
    "fuelStepBp" INTEGER NOT NULL DEFAULT 200 CHECK ("fuelStepBp" >= 0),
    "failedDeliveryBp" INTEGER NOT NULL DEFAULT 6000 CHECK ("failedDeliveryBp" BETWEEN 0 AND 10000),
    "handlingPaise" INTEGER NOT NULL DEFAULT 3000 CHECK ("handlingPaise" >= 0),
    "latePenaltyPaise" INTEGER NOT NULL DEFAULT 10000 CHECK ("latePenaltyPaise" >= 0),
    "roadFactorBp" INTEGER NOT NULL DEFAULT 13000 CHECK ("roadFactorBp" BETWEEN 10000 AND 30000),
    "baseDeliveryDays" INTEGER NOT NULL DEFAULT 2 CHECK ("baseDeliveryDays" >= 0),
    "kmPerExtraDay" INTEGER NOT NULL DEFAULT 100 CHECK ("kmPerExtraDay" > 0),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedBy" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "logistics_delivery_settings_pkey" PRIMARY KEY ("id")
);
INSERT INTO "logistics_delivery_settings" ("id") VALUES (1);

-- CreateTable
CREATE TABLE "logistics_warehouse_delivery_minimums" (
    "warehouseId" UUID NOT NULL,
    "minFeePaise" INTEGER NOT NULL CHECK ("minFeePaise" >= 0),
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "logistics_warehouse_delivery_minimums_pkey" PRIMARY KEY ("warehouseId")
);

-- CreateTable
CREATE TABLE "logistics_fuel_prices" (
    "id" UUID NOT NULL,
    "area" VARCHAR(10) NOT NULL DEFAULT 'ALL',
    "effectiveOn" DATE NOT NULL,
    "pricePaise" INTEGER NOT NULL CHECK ("pricePaise" > 0),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "logistics_fuel_prices_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "logistics_fuel_prices_area_effectiveOn_key" ON "logistics_fuel_prices"("area", "effectiveOn");

-- CreateTable
CREATE TABLE "logistics_delivery_lanes" (
    "warehouseId" UUID NOT NULL,
    "pinCode" CHAR(6) NOT NULL,
    "roadKm" DECIMAL(7,1) NOT NULL,
    "deliveryDays" INTEGER NOT NULL,
    "outOfRoutePaise" INTEGER NOT NULL DEFAULT 0,
    "estimated" BOOLEAN NOT NULL DEFAULT false,
    "source" VARCHAR(6) NOT NULL DEFAULT 'AUTO',
    "laneVersion" INTEGER NOT NULL,
    CONSTRAINT "logistics_delivery_lanes_pkey" PRIMARY KEY ("warehouseId", "pinCode")
);
CREATE INDEX "logistics_delivery_lanes_pinCode_idx" ON "logistics_delivery_lanes"("pinCode");

-- CreateTable
CREATE TABLE "logistics_lane_overrides" (
    "warehouseId" UUID NOT NULL,
    "pinCode" CHAR(6) NOT NULL,
    "roadKm" DECIMAL(7,1) CHECK ("roadKm" >= 0),
    "deliveryDays" INTEGER CHECK ("deliveryDays" >= 0),
    "outOfRoutePaise" INTEGER CHECK ("outOfRoutePaise" >= 0),
    "reason" VARCHAR(500) NOT NULL,
    "updatedBy" UUID NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "logistics_lane_overrides_pkey" PRIMARY KEY ("warehouseId", "pinCode")
);

-- CreateTable
CREATE TABLE "logistics_delivery_rate_publishes" (
    "id" UUID NOT NULL,
    "version" INTEGER,
    "status" VARCHAR(10) NOT NULL CHECK ("status" IN ('PENDING', 'PUBLISHED', 'REJECTED', 'CANCELLED')),
    "snapshot" JSONB NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "requestedBy" UUID NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" VARCHAR(500),
    CONSTRAINT "logistics_delivery_rate_publishes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "logistics_delivery_rate_publishes_sod" CHECK ("decidedBy" IS NULL OR "decidedBy" <> "requestedBy"),
    CONSTRAINT "logistics_delivery_rate_publishes_version" CHECK (("status" = 'PUBLISHED') = ("version" IS NOT NULL))
);
CREATE UNIQUE INDEX "logistics_delivery_rate_publishes_version_key" ON "logistics_delivery_rate_publishes"("version");
CREATE INDEX "logistics_delivery_rate_publishes_status_requestedAt_idx" ON "logistics_delivery_rate_publishes"("status", "requestedAt");
-- Two admins can never have two publishes waiting.
CREATE UNIQUE INDEX "logistics_delivery_rate_publishes_one_pending" ON "logistics_delivery_rate_publishes"((true)) WHERE "status" = 'PENDING';

-- A published version is immutable.
CREATE FUNCTION "logistics_delivery_rate_publishes_frozen"() RETURNS trigger AS $$
BEGIN
  IF OLD."status" <> 'PENDING' THEN
    RAISE EXCEPTION 'delivery rate publish % is % and cannot change', OLD."id", OLD."status";
  END IF;
  IF NEW."snapshot" IS DISTINCT FROM OLD."snapshot" THEN
    RAISE EXCEPTION 'delivery rate publish snapshot is frozen';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "logistics_delivery_rate_publishes_frozen" BEFORE UPDATE ON "logistics_delivery_rate_publishes"
  FOR EACH ROW EXECUTE FUNCTION "logistics_delivery_rate_publishes_frozen"();
CREATE FUNCTION "logistics_delivery_rate_publishes_no_delete"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'delivery rate publishes are append-only';
END $$ LANGUAGE plpgsql;
CREATE TRIGGER "logistics_delivery_rate_publishes_no_delete" BEFORE DELETE ON "logistics_delivery_rate_publishes"
  FOR EACH ROW EXECUTE FUNCTION "logistics_delivery_rate_publishes_no_delete"();

-- order-service: frozen fee quote + read models of published rates and lanes.
ALTER TABLE "orders" ADD COLUMN "freightBreakdown" JSONB, ADD COLUMN "freightRateVersion" INTEGER;
ALTER TABLE "order_warehouses" ADD COLUMN "completeLaneVersion" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "order_delivery_rates" (
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "order_delivery_rates_pkey" PRIMARY KEY ("version")
);

-- CreateTable
CREATE TABLE "order_delivery_lanes" (
    "warehouseId" UUID NOT NULL,
    "pinCode" CHAR(6) NOT NULL,
    "roadKm" DECIMAL(7,1) NOT NULL,
    "deliveryDays" INTEGER NOT NULL,
    "outOfRoutePaise" INTEGER NOT NULL DEFAULT 0,
    "estimated" BOOLEAN NOT NULL DEFAULT false,
    "laneVersion" INTEGER NOT NULL,
    CONSTRAINT "order_delivery_lanes_pkey" PRIMARY KEY ("warehouseId", "pinCode")
);
CREATE INDEX "order_delivery_lanes_pinCode_idx" ON "order_delivery_lanes"("pinCode");

-- CreateTable
CREATE TABLE "order_delivery_lane_chunks" (
    "warehouseId" UUID NOT NULL,
    "laneVersion" INTEGER NOT NULL,
    "chunk" INTEGER NOT NULL,
    "of" INTEGER NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "order_delivery_lane_chunks_pkey" PRIMARY KEY ("warehouseId", "laneVersion", "chunk")
);
