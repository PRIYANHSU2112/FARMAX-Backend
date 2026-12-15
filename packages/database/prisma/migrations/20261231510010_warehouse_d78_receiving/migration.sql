-- D-78 (Warehouse Figma v5) receiving slice: GRN approval, inspection evidence, line temperature,
-- comment thread. Nullable / defaulted columns and one new (empty) table.

-- AlterTable
ALTER TABLE "warehouse_receivings" ADD COLUMN     "grnSubmittedAt" TIMESTAMP(3),
ADD COLUMN     "grnSubmittedBy" UUID,
ADD COLUMN     "grnApprovalTier" SMALLINT,
ADD COLUMN     "grnRequiredPermission" VARCHAR(60),
ADD COLUMN     "grnRejectedAt" TIMESTAMP(3),
ADD COLUMN     "grnRejectedBy" UUID,
ADD COLUMN     "grnRejectionNote" VARCHAR(500),
ADD COLUMN     "inspectionMediaIds" UUID[] DEFAULT ARRAY[]::UUID[];

-- AlterTable
ALTER TABLE "warehouse_receiving_lines" ADD COLUMN     "tempC" DECIMAL(5,1);

-- CreateTable
CREATE TABLE "warehouse_receiving_comments" (
    "id" UUID NOT NULL,
    "receivingId" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "body" VARCHAR(1000) NOT NULL,
    "createdBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "warehouse_receiving_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "warehouse_receiving_comments_receivingId_createdAt_idx" ON "warehouse_receiving_comments"("receivingId", "createdAt");
