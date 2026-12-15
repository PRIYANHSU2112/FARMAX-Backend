-- D-79 P5: vendor product-information uploads/rows, catalogue checks and corrections (vendor-service).

-- CreateTable
CREATE TABLE "vendor_product_info_uploads" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "fileName" VARCHAR(200) NOT NULL,
    "format" VARCHAR(4) NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "size" INTEGER NOT NULL,
    "raw" BYTEA,
    "status" VARCHAR(12) NOT NULL DEFAULT 'VALIDATING',
    "failReason" VARCHAR(300),
    "ignoredColumns" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "rowsTotal" INTEGER NOT NULL DEFAULT 0,
    "rowsGood" INTEGER NOT NULL DEFAULT 0,
    "rowsWaiting" INTEGER NOT NULL DEFAULT 0,
    "rowsApproved" INTEGER NOT NULL DEFAULT 0,
    "rowsRejected" INTEGER NOT NULL DEFAULT 0,
    "uploadedBy" UUID NOT NULL,
    "parsedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "vendor_product_info_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_product_info_rows" (
    "id" UUID NOT NULL,
    "uploadId" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "rowNo" INTEGER NOT NULL,
    "values" JSONB NOT NULL,
    "errors" JSONB NOT NULL DEFAULT '[]',
    "state" VARCHAR(10) NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "variantId" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "vendor_product_info_rows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_catalogue_checks" (
    "vendorId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "verifiedRev" VARCHAR(24),
    "verifiedBy" UUID,
    "verifiedAt" TIMESTAMP(3),
    "waivedRev" VARCHAR(24),
    "waivedBy" UUID,
    "waivedAt" TIMESTAMP(3),
    "waiveReason" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "vendor_catalogue_checks_pkey" PRIMARY KEY ("vendorId","variantId")
);

-- CreateTable
CREATE TABLE "vendor_catalogue_corrections" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "variantId" UUID NOT NULL,
    "itemName" VARCHAR(250) NOT NULL,
    "fieldKey" VARCHAR(40) NOT NULL,
    "fieldLabel" VARCHAR(80) NOT NULL,
    "currentValue" VARCHAR(2000),
    "requested" VARCHAR(2000) NOT NULL,
    "reasonCode" VARCHAR(30) NOT NULL,
    "note" VARCHAR(500),
    "evidenceKey" VARCHAR(300),
    "evidenceName" VARCHAR(200),
    "status" VARCHAR(10) NOT NULL DEFAULT 'OPEN',
    "requestedBy" UUID NOT NULL,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "vendor_catalogue_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vendor_product_info_uploads_vendorId_createdAt_id_idx" ON "vendor_product_info_uploads"("vendorId", "createdAt", "id");

-- CreateIndex
CREATE INDEX "vendor_product_info_uploads_status_createdAt_id_idx" ON "vendor_product_info_uploads"("status", "createdAt", "id");

-- CreateIndex
CREATE INDEX "vendor_product_info_rows_vendorId_state_idx" ON "vendor_product_info_rows"("vendorId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_product_info_rows_uploadId_rowNo_key" ON "vendor_product_info_rows"("uploadId", "rowNo");

-- CreateIndex
CREATE INDEX "vendor_catalogue_corrections_vendorId_variantId_status_idx" ON "vendor_catalogue_corrections"("vendorId", "variantId", "status");

-- CreateIndex
CREATE INDEX "vendor_catalogue_corrections_status_createdAt_id_idx" ON "vendor_catalogue_corrections"("status", "createdAt", "id");
