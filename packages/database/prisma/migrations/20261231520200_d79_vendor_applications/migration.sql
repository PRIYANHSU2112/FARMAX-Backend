-- D-79 P3: public vendor onboarding (applications, files, registry checks, acknowledgements). New empty tables: plain indexes.
-- CreateTable
CREATE TABLE "vendor_applications" (
    "id" UUID NOT NULL,
    "appNo" VARCHAR(20) NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'DRAFT',
    "companyName" VARCHAR(160) NOT NULL,
    "registeredAddress" VARCHAR(500) NOT NULL,
    "companyEmail" VARCHAR(254) NOT NULL,
    "gstin" CHAR(15) NOT NULL,
    "contactName" VARCHAR(120) NOT NULL,
    "contactEmail" VARCHAR(254) NOT NULL,
    "mobile" VARCHAR(16) NOT NULL,
    "categoryIds" UUID[],
    "signatoryName" VARCHAR(120),
    "signatoryAadhaarLast4" CHAR(4),
    "mobileVerifiedAt" TIMESTAMP(3),
    "pan" CHAR(10),
    "cin" VARCHAR(21),
    "kycGstin" CHAR(15),
    "stateCode" CHAR(2),
    "legalName" VARCHAR(160),
    "address" JSONB,
    "kycNote" VARCHAR(500),
    "kycEnteredBy" UUID,
    "kycEnteredAt" TIMESTAMP(3),
    "identityConfirmedBy" UUID,
    "identityConfirmedAt" TIMESTAMP(3),
    "consentAt" TIMESTAMP(3),
    "consentIp" VARCHAR(45),
    "submittedAt" TIMESTAMP(3),
    "reviewStartedAt" TIMESTAMP(3),
    "reviewStartedBy" UUID,
    "returnedAt" TIMESTAMP(3),
    "returnNote" VARCHAR(1000),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" VARCHAR(1000),
    "previousId" UUID,
    "vendorId" UUID,
    "sagaId" UUID,
    "resumeJti" VARCHAR(32),
    "resumeExpiresAt" TIMESTAMP(3),
    "sessionNo" INTEGER NOT NULL DEFAULT 0,
    "lastActivityAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "erasureRequestedBy" UUID,
    "erasureRequestedAt" TIMESTAMP(3),
    "erasureRef" VARCHAR(120),
    "erasedAt" TIMESTAMP(3),
    "erasedBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_applications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_application_documents" (
    "id" UUID NOT NULL,
    "applicationId" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "type" VARCHAR(40) NOT NULL,
    "label" VARCHAR(120),
    "number" VARCHAR(60),
    "validUntil" DATE,
    "fileKey" VARCHAR(300) NOT NULL,
    "fileName" VARCHAR(200) NOT NULL,
    "fileSha256" CHAR(64),
    "mime" VARCHAR(60) NOT NULL,
    "size" INTEGER NOT NULL,
    "status" VARCHAR(10) NOT NULL DEFAULT 'UPLOADED',
    "problem" VARCHAR(300),
    "returnReason" VARCHAR(500),
    "replacesId" UUID,
    "reviewedBy" UUID,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_application_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_registry_checks" (
    "id" UUID NOT NULL,
    "applicationId" UUID,
    "vendorId" UUID,
    "check" VARCHAR(20) NOT NULL,
    "source" VARCHAR(200) NOT NULL,
    "result" VARCHAR(8) NOT NULL,
    "note" VARCHAR(500),
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "enteredBy" UUID NOT NULL,
    "signedOffBy" UUID,
    "signedOffAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_registry_checks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_acknowledgements" (
    "id" UUID NOT NULL,
    "vendorId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "documentKey" VARCHAR(40) NOT NULL,
    "documentVersion" VARCHAR(20) NOT NULL,
    "ip" VARCHAR(45),
    "acknowledgedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_acknowledgements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vendor_applications_appNo_key" ON "vendor_applications"("appNo");

-- CreateIndex
CREATE INDEX "vendor_applications_status_submittedAt_id_idx" ON "vendor_applications"("status", "submittedAt", "id");

-- CreateIndex
CREATE INDEX "vendor_applications_gstin_idx" ON "vendor_applications"("gstin");

-- CreateIndex
CREATE INDEX "vendor_applications_mobile_lastActivityAt_idx" ON "vendor_applications"("mobile", "lastActivityAt");

-- CreateIndex
CREATE INDEX "vendor_applications_contactEmail_lastActivityAt_idx" ON "vendor_applications"("contactEmail", "lastActivityAt");

-- CreateIndex
CREATE INDEX "vendor_applications_status_lastActivityAt_idx" ON "vendor_applications"("status", "lastActivityAt");

-- CreateIndex
CREATE INDEX "vendor_application_documents_applicationId_status_idx" ON "vendor_application_documents"("applicationId", "status");

-- CreateIndex
CREATE INDEX "vendor_registry_checks_applicationId_createdAt_idx" ON "vendor_registry_checks"("applicationId", "createdAt");

-- CreateIndex
CREATE INDEX "vendor_registry_checks_vendorId_createdAt_idx" ON "vendor_registry_checks"("vendorId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_acknowledgements_vendorId_userId_documentKey_documen_key" ON "vendor_acknowledgements"("vendorId", "userId", "documentKey", "documentVersion");

