-- D-80 P5: cold-chain and normal items of one order ship apart from the same warehouse.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_shipments_open_order_group_key" ON "warehouse_shipments" ("orderId", "warehouseId", "coldRequired") WHERE "status" IN ('PENDING_RELEASE', 'RELEASED', 'ALLOCATED', 'ASSIGNED', 'PICKING', 'PACKING', 'QC', 'READY_TO_DISPATCH');
