-- D-79 P8: one promotion per source (liq:<programmeId>).
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "promotions_sourceRef_key" ON "promotions"("sourceRef");
