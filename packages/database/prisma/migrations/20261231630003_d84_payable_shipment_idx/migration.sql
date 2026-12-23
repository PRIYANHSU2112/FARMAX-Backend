-- D-84: payables of a shipment that was just delivered.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payables_shipmentId_idx" ON "vendor_payables"("shipmentId");
