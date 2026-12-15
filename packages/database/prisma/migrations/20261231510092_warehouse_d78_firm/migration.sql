-- D-78 C52: firm documents of a warehouse (one current file per type).
CREATE TABLE "warehouse_warehouse_documents" (
    "id" UUID NOT NULL,
    "warehouseId" UUID NOT NULL,
    "docType" VARCHAR(20) NOT NULL,
    "mediaKey" VARCHAR(300) NOT NULL,
    "mime" VARCHAR(100) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "fileName" VARCHAR(200),
    "uploadedBy" UUID NOT NULL,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "warehouse_warehouse_documents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "warehouse_warehouse_documents_type_check" CHECK ("docType" IN ('GST_CERTIFICATE', 'ADDRESS_PROOF', 'AGREEMENT'))
);
CREATE UNIQUE INDEX "warehouse_warehouse_documents_warehouseId_docType_key" ON "warehouse_warehouse_documents"("warehouseId", "docType");

-- D-78 D11: the warehouse bank account, account number AES-256-GCM encrypted (D-77 payee pattern).
CREATE TABLE "warehouse_bank_accounts" (
    "warehouseId" UUID NOT NULL,
    "holderName" VARCHAR(120) NOT NULL,
    "ifsc" CHAR(11) NOT NULL,
    "last4" CHAR(4) NOT NULL,
    "accountCipher" BYTEA NOT NULL,
    "accountKid" VARCHAR(16) NOT NULL,
    "proofKey" VARCHAR(300),
    "proofMime" VARCHAR(100),
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedBy" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_bank_accounts_pkey" PRIMARY KEY ("warehouseId")
);
