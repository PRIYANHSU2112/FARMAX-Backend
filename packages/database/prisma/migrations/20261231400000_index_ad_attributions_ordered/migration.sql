-- D-76 P7 #71: ad orders by order time (one CONCURRENTLY index per file).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ad_attributions_orderedAt_idx" ON "ad_attributions" ("orderedAt");
