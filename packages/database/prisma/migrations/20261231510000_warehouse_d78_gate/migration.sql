-- D-78 (Warehouse Figma v5) gate slice: nullable / defaulted columns only (no table rewrite).

-- AlterTable
ALTER TABLE "warehouse_gate_entries" ADD COLUMN     "holdVarianceType" VARCHAR(20),
ADD COLUMN     "holdVarianceReason" VARCHAR(30),
ADD COLUMN     "transporterName" VARCHAR(120),
ADD COLUMN     "appointmentId" UUID,
ADD COLUMN     "sealNo" VARCHAR(40),
ADD COLUMN     "sealCondition" VARCHAR(10),
ADD COLUMN     "sealPhotoKey" VARCHAR(300),
ADD COLUMN     "sealVerifiedBy" UUID,
ADD COLUMN     "sealVerifiedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "warehouse_asns" ADD COLUMN     "holdReason" VARCHAR(30),
ADD COLUMN     "holdNote" VARCHAR(500),
ADD COLUMN     "holdAt" TIMESTAMP(3),
ADD COLUMN     "holdBy" UUID,
ADD COLUMN     "lastReminderAt" TIMESTAMP(3),
ADD COLUMN     "reminderCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "correctionRequestedAt" TIMESTAMP(3),
ADD COLUMN     "correctionNote" VARCHAR(500);

-- AlterTable
ALTER TABLE "warehouse_dock_bookings" ADD COLUMN     "unloadMinutes" INTEGER,
ADD COLUMN     "storageClass" VARCHAR(20),
ADD COLUMN     "priority" VARCHAR(10);
