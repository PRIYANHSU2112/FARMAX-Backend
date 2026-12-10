-- D-75 P4 dispatch activity feed: latest shipment events first (existing table: one CONCURRENTLY index per file).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_shipment_events_at_idx" ON "warehouse_shipment_events"("at" DESC);
