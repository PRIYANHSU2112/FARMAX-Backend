-- AlterTable
ALTER TABLE "vendor_licences" ADD COLUMN     "fileKey" VARCHAR(300),
ADD COLUMN     "fileName" VARCHAR(200),
ADD COLUMN     "remindedBand" VARCHAR(8),
ADD COLUMN     "source" VARCHAR(8) NOT NULL DEFAULT 'STAFF';

-- CreateTable
CREATE TABLE "vendor_agreements" (
    "id" UUID NOT NULL,
    "agreementNo" VARCHAR(20) NOT NULL,
    "vendorId" UUID NOT NULL,
    "kind" VARCHAR(16) NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "status" VARCHAR(12) NOT NULL DEFAULT 'DRAFT',
    "termStart" DATE NOT NULL,
    "termEnd" DATE NOT NULL,
    "renewalDate" DATE,
    "clauses" JSONB NOT NULL DEFAULT '[]',
    "rates" JSONB NOT NULL DEFAULT '[]',
    "supersedesId" UUID,
    "contentSha256" CHAR(64),
    "acceptBy" DATE,
    "createdBy" UUID NOT NULL,
    "sentBy" UUID,
    "sentAt" TIMESTAMP(3),
    "acceptedBy" UUID,
    "acceptedName" VARCHAR(120),
    "acceptedIp" VARCHAR(64),
    "acceptedAt" TIMESTAMP(3),
    "acceptedPhone" VARCHAR(20),
    "declinedBy" UUID,
    "declinedAt" TIMESTAMP(3),
    "declineReason" VARCHAR(500),
    "withdrawnBy" UUID,
    "withdrawnAt" TIMESTAMP(3),
    "withdrawReason" VARCHAR(500),
    "countersignedBy" UUID,
    "countersignedAt" TIMESTAMP(3),
    "terminatedBy" UUID,
    "terminatedAt" TIMESTAMP(3),
    "terminationReason" VARCHAR(500),
    "endedAt" TIMESTAMP(3),
    "remindedDays" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_agreements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_scorecard_months" (
    "vendorId" UUID NOT NULL,
    "month" CHAR(7) NOT NULL,
    "measures" JSONB NOT NULL,
    "score" INTEGER,
    "grade" CHAR(1),
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_scorecard_months_pkey" PRIMARY KEY ("vendorId","month")
);

-- CreateIndex
CREATE UNIQUE INDEX "vendor_agreements_agreementNo_key" ON "vendor_agreements"("agreementNo");

-- CreateIndex
CREATE INDEX "vendor_agreements_vendorId_status_termEnd_idx" ON "vendor_agreements"("vendorId", "status", "termEnd");

-- CreateIndex
CREATE INDEX "vendor_agreements_status_acceptBy_idx" ON "vendor_agreements"("status", "acceptBy");

-- CreateIndex
CREATE INDEX "vendor_agreements_status_termEnd_idx" ON "vendor_agreements"("status", "termEnd");

-- CreateIndex
CREATE INDEX "vendor_agreements_status_createdAt_id_idx" ON "vendor_agreements"("status", "createdAt", "id");

-- CreateIndex
CREATE INDEX "vendor_scorecard_months_month_grade_idx" ON "vendor_scorecard_months"("month", "grade");

