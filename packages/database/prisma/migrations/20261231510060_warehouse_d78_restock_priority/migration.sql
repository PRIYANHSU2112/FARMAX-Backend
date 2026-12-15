-- D-78 C32: priority of a restock request (additive).
ALTER TABLE "warehouse_restock_requests" ADD COLUMN "priority" VARCHAR(10) NOT NULL DEFAULT 'NORMAL';
