CREATE INDEX CONCURRENTLY "support_tickets_lastMessageAt_id_idx" ON "support_tickets"("lastMessageAt" DESC, "id" DESC);
