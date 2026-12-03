-- AlterEnum (D-67 Phase 7: transfer trucks)
ALTER TYPE "WmsTripType" ADD VALUE 'TRANSFER';

-- AlterTable
ALTER TABLE "warehouse_asset_movements" ADD COLUMN     "transferId" UUID;

-- AlterTable
ALTER TABLE "warehouse_assets" ADD COLUMN     "currentTransferId" UUID;

-- AlterTable
ALTER TABLE "warehouse_transfers" ADD COLUMN     "appDriverTrip" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "departedAt" TIMESTAMP(3),
ADD COLUMN     "dropCustodyId" UUID,
ADD COLUMN     "dropCustodyStatus" VARCHAR(10) NOT NULL DEFAULT 'NONE',
ADD COLUMN     "tripId" UUID;

-- CreateTable
CREATE TABLE "warehouse_dispatch_trip_transfers" (
    "tripId" UUID NOT NULL,
    "transferId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,

    CONSTRAINT "warehouse_dispatch_trip_transfers_pkey" PRIMARY KEY ("tripId","transferId")
);

-- CreateTable
CREATE TABLE "warehouse_transfer_packages" (
    "id" UUID NOT NULL,
    "transferId" UUID NOT NULL,
    "boxNo" INTEGER NOT NULL,
    "packageType" "WmsPackageType" NOT NULL DEFAULT 'BOX',
    "shipperTag" VARCHAR(40),
    "loggerSerial" VARCHAR(40),
    "sealNo" VARCHAR(40),
    "coolantCount" INTEGER NOT NULL DEFAULT 0,
    "tempMinC" DECIMAL(5,1),
    "tempMaxC" DECIMAL(5,1),
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_transfer_packages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "warehouse_dispatch_trip_transfers_transferId_idx" ON "warehouse_dispatch_trip_transfers"("transferId");

-- CreateIndex
CREATE UNIQUE INDEX "warehouse_transfer_packages_transferId_boxNo_key" ON "warehouse_transfer_packages"("transferId", "boxNo");

-- AddForeignKey
ALTER TABLE "warehouse_dispatch_trip_transfers" ADD CONSTRAINT "warehouse_dispatch_trip_transfers_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "warehouse_dispatch_trips"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "warehouse_transfer_packages" ADD CONSTRAINT "warehouse_transfer_packages_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "warehouse_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
