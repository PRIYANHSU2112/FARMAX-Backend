-- D-78 C40: dispatcher and handover checks recorded at staging.
ALTER TABLE "warehouse_shipments" ADD COLUMN "dispatcherId" UUID, ADD COLUMN "handoverChecks" JSONB;
