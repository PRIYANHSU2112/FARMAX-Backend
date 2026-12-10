-- D-75 P4 dispatch (07 + W11): trip flow (cut-over, window, checklist, scan-out, driver ack), re-delivery
-- legs, route transit, carrier fit fields, package loads, POD seals, shipment documents, delivery attempts,
-- tracking links, courier consignments + pieces, trip ↔ gate entry link. New tables carry their indexes.

CREATE TYPE "WmsCourierStatus" AS ENUM ('BOOKED', 'HANDED_OVER', 'CANCELLED');

CREATE TYPE "WmsShipmentDocType" AS ENUM ('EWAY_BILL', 'LR_COPY');

CREATE TYPE "WmsShipmentDocStatus" AS ENUM ('ACTIVE', 'CANCELLED');

CREATE TYPE "WmsAttemptOutcome" AS ENUM ('FAILED', 'DELIVERED');

CREATE TYPE "WmsAttemptDecision" AS ENUM ('REATTEMPT', 'RETURN');

ALTER TABLE "warehouse_dispatch_carriers" ADD COLUMN     "coldCapable" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "routeIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "slaHours" INTEGER;

ALTER TABLE "warehouse_dispatch_routes" ADD COLUMN     "distanceKm" DECIMAL(8,1),
ADD COLUMN     "transitMinutes" INTEGER;

ALTER TABLE "warehouse_dispatch_trip_pings" ADD COLUMN     "batteryPct" INTEGER;

ALTER TABLE "warehouse_dispatch_trip_shipments" ADD COLUMN     "leg" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "warehouse_dispatch_trips" ADD COLUMN     "checklist" JSONB,
ADD COLUMN     "checklistAssignmentVersion" INTEGER,
ADD COLUMN     "checklistConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "checklistConfirmedBy" UUID,
ADD COLUMN     "driverAckAt" TIMESTAMP(3),
ADD COLUMN     "driverAckBy" UUID,
ADD COLUMN     "driverAckName" VARCHAR(120),
ADD COLUMN     "flowVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "lastBatteryPct" INTEGER,
ADD COLUMN     "scanOutDoneAt" TIMESTAMP(3),
ADD COLUMN     "tareSlipNo" VARCHAR(40),
ADD COLUMN     "windowEnd" TIMESTAMP(3),
ADD COLUMN     "windowStart" TIMESTAMP(3);

ALTER TABLE "warehouse_packages" ADD COLUMN     "loadedAt" TIMESTAMP(3),
ADD COLUMN     "loadedBy" UUID,
ADD COLUMN     "loadedTripId" UUID;

ALTER TABLE "warehouse_pods" ADD COLUMN     "receivedPackages" INTEGER,
ADD COLUMN     "sealNos" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "sealsIntact" BOOLEAN;

ALTER TABLE "warehouse_shipments" ADD COLUMN     "rescheduledFor" TIMESTAMP(3),
ADD COLUMN     "rescheduledUntil" TIMESTAMP(3);

CREATE TABLE "warehouse_courier_consignments" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "carrierId" UUID NOT NULL,
    "awbNo" VARCHAR(40) NOT NULL,
    "status" "WmsCourierStatus" NOT NULL DEFAULT 'BOOKED',
    "mediaKey" VARCHAR(300),
    "note" VARCHAR(300),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "handedOverAt" TIMESTAMP(3),
    "handedOverBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelReason" VARCHAR(300),
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "warehouse_courier_consignments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_courier_pieces" (
    "consignmentId" UUID NOT NULL,
    "packageId" UUID NOT NULL,
    "carrierId" UUID NOT NULL,
    "awbNo" VARCHAR(40),
    "scannedAt" TIMESTAMP(3),
    "scannedBy" UUID,

    CONSTRAINT "warehouse_courier_pieces_pkey" PRIMARY KEY ("consignmentId","packageId")
);

CREATE TABLE "warehouse_dispatch_trip_gate_entries" (
    "tripId" UUID NOT NULL,
    "gateEntryId" UUID NOT NULL,
    "linkedBy" UUID,
    "linkedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_dispatch_trip_gate_entries_pkey" PRIMARY KEY ("tripId")
);

CREATE TABLE "warehouse_shipment_documents" (
    "id" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "docType" "WmsShipmentDocType" NOT NULL,
    "refNo" VARCHAR(40) NOT NULL,
    "validUntil" TIMESTAMP(3),
    "mediaKey" VARCHAR(300),
    "status" "WmsShipmentDocStatus" NOT NULL DEFAULT 'ACTIVE',
    "note" VARCHAR(300),
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" VARCHAR(300),

    CONSTRAINT "warehouse_shipment_documents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_delivery_attempts" (
    "id" UUID NOT NULL,
    "shipmentId" UUID NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "tripId" UUID,
    "outcome" "WmsAttemptOutcome" NOT NULL,
    "reason" VARCHAR(300),
    "note" VARCHAR(500),
    "actorType" VARCHAR(10) NOT NULL,
    "actorId" UUID,
    "at" TIMESTAMP(3) NOT NULL,
    "decision" "WmsAttemptDecision",
    "slotStart" TIMESTAMP(3),
    "slotEnd" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "warehouse_delivery_attempts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "warehouse_tracking_links" (
    "token" VARCHAR(32) NOT NULL,
    "shipmentId" UUID NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "warehouse_tracking_links_pkey" PRIMARY KEY ("token")
);

CREATE INDEX "warehouse_courier_consignments_warehouseId_status_createdAt_idx" ON "warehouse_courier_consignments"("warehouseId", "status", "createdAt" DESC);

CREATE UNIQUE INDEX "warehouse_courier_consignments_carrierId_awbNo_key" ON "warehouse_courier_consignments"("carrierId", "awbNo");

CREATE UNIQUE INDEX "warehouse_courier_pieces_carrierId_awbNo_key" ON "warehouse_courier_pieces"("carrierId", "awbNo");

CREATE UNIQUE INDEX "warehouse_dispatch_trip_gate_entries_gateEntryId_key" ON "warehouse_dispatch_trip_gate_entries"("gateEntryId");

CREATE INDEX "warehouse_shipment_documents_shipmentId_idx" ON "warehouse_shipment_documents"("shipmentId");

CREATE UNIQUE INDEX "warehouse_delivery_attempts_shipmentId_attemptNo_key" ON "warehouse_delivery_attempts"("shipmentId", "attemptNo");

CREATE UNIQUE INDEX "warehouse_tracking_links_shipmentId_key" ON "warehouse_tracking_links"("shipmentId");

ALTER TABLE "warehouse_courier_pieces" ADD CONSTRAINT "warehouse_courier_pieces_consignmentId_fkey" FOREIGN KEY ("consignmentId") REFERENCES "warehouse_courier_consignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One ACTIVE document of a type per shipment; one live courier consignment per shipment.
CREATE UNIQUE INDEX "warehouse_shipment_documents_active_key" ON "warehouse_shipment_documents"("shipmentId", "docType") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "warehouse_courier_consignments_live_key" ON "warehouse_courier_consignments"("shipmentId") WHERE "status" <> 'CANCELLED';
