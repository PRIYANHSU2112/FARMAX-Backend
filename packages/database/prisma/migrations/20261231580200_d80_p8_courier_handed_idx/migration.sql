-- Handed-over courier consignments in order: logistics trip costing pages by (handedOverAt, id).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_courier_consignments_handedOverAt_id_idx" ON "warehouse_courier_consignments" ("handedOverAt", "id");
