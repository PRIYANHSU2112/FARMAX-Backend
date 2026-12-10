-- D-75 P4 scan-out: packages loaded on a trip (existing table: one CONCURRENTLY index per file).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "warehouse_packages_loadedTripId_idx" ON "warehouse_packages"("loadedTripId");
