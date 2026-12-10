CREATE INDEX CONCURRENTLY "warehouse_receipt_lines_pending_grn_idx" ON "warehouse_receipt_lines"("batchId") WHERE "pendingGrnQty" > 0;
