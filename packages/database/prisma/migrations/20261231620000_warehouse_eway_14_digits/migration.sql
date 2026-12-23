-- E-way bill numbers grow from 12 to 14 digits on 1 Jan 2027 (GSTN advisory 687); both lengths stay
-- valid. Widening a VARCHAR changes the catalogue only: no table rewrite, no index rebuild.
ALTER TABLE "warehouse_eway_bills" ALTER COLUMN "ewbNo" TYPE VARCHAR(14);
ALTER TABLE "warehouse_transfer_docs" ALTER COLUMN "ewayNo" TYPE VARCHAR(14);
ALTER TABLE "warehouse_vendor_returns" ALTER COLUMN "ewayNo" TYPE VARCHAR(14);
