CREATE INDEX CONCURRENTLY "orders_refund_action_idx" ON "orders"("updatedAt") WHERE "refundStatus" = 'ACTION_REQUIRED';
