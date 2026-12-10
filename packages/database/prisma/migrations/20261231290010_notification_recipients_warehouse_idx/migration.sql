CREATE INDEX CONCURRENTLY "notification_recipients_userId_app_warehouseId_createdAt_id_idx" ON "notification_recipients"("userId", "app", "warehouseId", "createdAt" DESC, "id" DESC);
