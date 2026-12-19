-- D-79 fix: the default status 'AWAITING_ELECTION' (17 characters) did not fit VARCHAR(16), so no
-- damage incident could be saved. Making a varchar longer rewrites neither the table nor its indexes.
ALTER TABLE "warehouse_damage_incidents" ALTER COLUMN "status" SET DATA TYPE VARCHAR(20);
