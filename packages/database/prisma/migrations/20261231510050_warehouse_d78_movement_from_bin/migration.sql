-- D-78 C25: source bin of a ledger move (additive, no backfill).
ALTER TABLE "warehouse_stock_movements" ADD COLUMN "fromBinId" UUID;
