-- D-80 phase 8: real trip cost, margin report, monthly rate proposals, waiting pay, failed-delivery charge.
ALTER TABLE "warehouse_dispatch_vehicles" ADD COLUMN "vehicleTypeCode" VARCHAR(30);
ALTER TABLE "warehouse_returns" ADD COLUMN "buyerFault" BOOLEAN;
ALTER TABLE "order_returns" ADD COLUMN "buyerFault" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "order_credit_note_requests" ADD COLUMN "chargePaise" BIGINT NOT NULL DEFAULT 0, ADD COLUMN "chargeDocNo" VARCHAR(16);
ALTER TABLE "logistics_rate_cards"
  ADD COLUMN "waitingFreeMin" INTEGER NOT NULL DEFAULT 20,
  ADD COLUMN "waitingPerHourPaise" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "logistics_vehicle_types" ADD COLUMN "minDrops" INTEGER;

CREATE TABLE "logistics_trip_costs" (
    "id" UUID NOT NULL,
    "kind" VARCHAR(8) NOT NULL,
    "no" VARCHAR(40) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vehicleId" UUID,
    "vehicleTypeCode" VARCHAR(30),
    "completedAt" TIMESTAMP(3) NOT NULL,
    "day" DATE NOT NULL,
    "km" DECIMAL(8,1) NOT NULL,
    "kmSource" VARCHAR(8) NOT NULL,
    "stops" INTEGER NOT NULL,
    "buyerKm" DECIMAL(9,1) NOT NULL,
    "kmPaise" INTEGER,
    "driverDayPaise" INTEGER,
    "helperDayPaise" INTEGER,
    "tollsDayPaise" INTEGER,
    "expensePaise" INTEGER,
    "ownVehicle" BOOLEAN NOT NULL DEFAULT false,
    "paidPaise" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "logistics_trip_costs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "logistics_trip_costs_day_warehouseId_idx" ON "logistics_trip_costs"("day", "warehouseId");
CREATE INDEX "logistics_trip_costs_completedAt_id_idx" ON "logistics_trip_costs"("completedAt", "id");

CREATE TABLE "logistics_delivery_facts" (
    "tripCostId" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "warehouseId" UUID NOT NULL,
    "pinCode" CHAR(6) NOT NULL,
    "tierCode" VARCHAR(30),
    "carriesFee" BOOLEAN NOT NULL,
    "fullFeePaise" INTEGER NOT NULL DEFAULT 0,
    "collectedPaise" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "logistics_delivery_facts_pkey" PRIMARY KEY ("tripCostId","shipmentId")
);
CREATE INDEX "logistics_delivery_facts_day_idx" ON "logistics_delivery_facts"("day");
CREATE INDEX "logistics_delivery_facts_orderId_idx" ON "logistics_delivery_facts"("orderId");
-- The order's delivery fee is counted once, whatever the number of deliveries.
CREATE UNIQUE INDEX "logistics_delivery_facts_fee_key" ON "logistics_delivery_facts"("orderId") WHERE "carriesFee";

CREATE TABLE "logistics_rate_suggestions" (
    "id" UUID NOT NULL,
    "month" DATE NOT NULL,
    "warehouseId" UUID NOT NULL,
    "vehicleTypeId" UUID NOT NULL,
    "trips" INTEGER NOT NULL,
    "stops" INTEGER NOT NULL,
    "routeKm" INTEGER NOT NULL,
    "drops" INTEGER NOT NULL,
    "routeShareBp" INTEGER NOT NULL,
    "costPerDropPaise" INTEGER NOT NULL,
    "avgFeePaise" INTEGER NOT NULL,
    "currentRouteShareBp" INTEGER NOT NULL,
    "currentBasePaise" INTEGER NOT NULL,
    "suggestedBasePaise" INTEGER NOT NULL,
    "suggestedMinDrops" INTEGER,
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "logistics_rate_suggestions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "logistics_rate_suggestions_month_warehouseId_vehicleTypeId_key" ON "logistics_rate_suggestions"("month", "warehouseId", "vehicleTypeId");
