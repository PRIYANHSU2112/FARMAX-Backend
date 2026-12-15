-- D-78 labels: copies per print job, reprint requests (D4).
ALTER TABLE "warehouse_label_print_jobs" ADD COLUMN "copies" INTEGER NOT NULL DEFAULT 1;

CREATE TABLE "warehouse_label_reprint_requests" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "codes" TEXT[],
    "copies" INTEGER NOT NULL DEFAULT 1,
    "reason" VARCHAR(300) NOT NULL,
    "format" VARCHAR(4),
    "printerId" VARCHAR(64),
    "status" VARCHAR(10) NOT NULL DEFAULT 'PENDING',
    "approvalTier" INTEGER,
    "requiredPermission" VARCHAR(60),
    "requestedBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(300),
    "printJobId" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "warehouse_label_reprint_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "warehouse_label_reprint_requests_warehouseId_status_created_idx" ON "warehouse_label_reprint_requests"("warehouseId", "status", "createdAt" DESC);
