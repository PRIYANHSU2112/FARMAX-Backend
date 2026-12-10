-- D-74 W7: queue product filter (table is new in this release: plain index).
ALTER TABLE "warehouse_label_consignments" ADD COLUMN "variantIds" UUID[];

CREATE INDEX "warehouse_label_consignments_variantIds_idx" ON "warehouse_label_consignments" USING GIN ("variantIds");
