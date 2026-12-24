-- D-84: an invoice number is used once per vendor; one that was sent back or uploaded again does not count.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "vendor_tax_invoices_live_number" ON "vendor_tax_invoices" ("vendorId", "number") WHERE "status" NOT IN ('REJECTED', 'REPLACED');
