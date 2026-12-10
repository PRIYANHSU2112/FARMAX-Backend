-- D-74 decision 13: bin used kg / m3 are computed from stock (never written); readers moved first.
ALTER TABLE "warehouse_bins" DROP COLUMN "usedVolumeM3",
DROP COLUMN "usedWeightKg";
