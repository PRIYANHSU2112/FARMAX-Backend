-- D-72 warehouse-service: membership priority fulfilment from order.placed.v1.
ALTER TABLE "warehouse_orders" ADD COLUMN "priority" "WmsShipmentPriority" NOT NULL DEFAULT 'STANDARD';
