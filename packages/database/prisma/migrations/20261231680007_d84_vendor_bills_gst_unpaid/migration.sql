-- D-84: GST of the daily bills that is not paid yet (one statement, no lock; rows leave it once paid).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "vendor_payables_gst_unpaid" ON "vendor_payables" ("vendorId") WHERE "billId" IS NOT NULL AND "gstRunId" IS NULL AND "gstPaise" <> 0 AND "status" <> 'CLOSED';
