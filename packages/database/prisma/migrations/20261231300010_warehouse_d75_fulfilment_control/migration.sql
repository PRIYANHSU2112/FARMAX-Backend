-- D-75 P1 fulfilment control (05) + invoice at order confirmation.
-- 05.07 "Confirm & assign" stamp, and the cache of the shipment's active invoice (order-service owns
-- it). invoiceDirtyAt is set in the same transaction as any change to the planned lines; the
-- invoice-order job clears it (crash-safe: the alerts-sweep re-enqueues dirty shipments).
ALTER TABLE "warehouse_shipments"
  ADD COLUMN "warehouseConfirmedAt" TIMESTAMP(3),
  ADD COLUMN "warehouseConfirmedBy" UUID,
  ADD COLUMN "invoiceDocNo" VARCHAR(30),
  ADD COLUMN "invoiceHash" VARCHAR(64),
  ADD COLUMN "invoiceIssuedAt" TIMESTAMP(3),
  ADD COLUMN "invoiceReplacedDocNo" VARCHAR(30),
  ADD COLUMN "invoiceDirtyAt" TIMESTAMP(3),
  ADD COLUMN "invoiceError" VARCHAR(300),
  ADD COLUMN "invoiceErrorAt" TIMESTAMP(3);

-- 05.01 "Allocated automatically": auto FEFO (SYSTEM) RELEASED → ALLOCATED per day.
ALTER TABLE "warehouse_fulfilment_daily" ADD COLUMN "autoAllocated" INTEGER NOT NULL DEFAULT 0;
