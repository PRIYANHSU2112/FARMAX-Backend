-- D-74 W6: receiving list display copies + trigram search (table is new in this release: plain index).
ALTER TABLE "warehouse_receivings" ADD COLUMN "vendorName" VARCHAR(120),
ADD COLUMN "gateEntryNo" VARCHAR(20),
ADD COLUMN "vehicleRegNo" VARCHAR(16),
ADD COLUMN "poNo" VARCHAR(20),
ADD COLUMN "asnRef" VARCHAR(40),
ADD COLUMN "dueAt" TIMESTAMP(3),
ADD COLUMN "searchText" VARCHAR(400) NOT NULL DEFAULT '';

CREATE INDEX "warehouse_receivings_search_trgm_idx" ON "warehouse_receivings" USING gin ("searchText" gin_trgm_ops);
