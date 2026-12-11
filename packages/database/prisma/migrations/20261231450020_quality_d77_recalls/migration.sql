-- D-77 W14.06 / W14.11: recall cases and recall notice tracking.
-- CreateEnum
CREATE TYPE "QaRecallStatus" AS ENUM ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CLOSED');

-- AlterTable
ALTER TABLE "quality_notices" ADD COLUMN     "ackAt" TIMESTAMP(3),
ADD COLUMN     "channel" VARCHAR(10) NOT NULL DEFAULT 'PUSH',
ADD COLUMN     "lastSentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "orderNo" VARCHAR(30),
ADD COLUMN     "resendCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "quality_recalls" (
    "id" UUID NOT NULL,
    "recallNo" VARCHAR(20) NOT NULL,
    "batchId" UUID NOT NULL,
    "status" "QaRecallStatus" NOT NULL DEFAULT 'PENDING_APPROVAL',
    "reason" VARCHAR(500) NOT NULL,
    "evidenceKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "auto" BOOLEAN NOT NULL DEFAULT false,
    "quarantineDecisionId" UUID,
    "recallDecisionId" UUID,
    "initiatedBy" UUID NOT NULL,
    "initiatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "closedBy" UUID,
    "closedAt" TIMESTAMP(3),
    "closeNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quality_recalls_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "quality_recalls_recallNo_key" ON "quality_recalls"("recallNo");

-- CreateIndex
CREATE INDEX "quality_recalls_status_initiatedAt_idx" ON "quality_recalls"("status", "initiatedAt" DESC);

-- CreateIndex
CREATE INDEX "quality_recalls_batchId_idx" ON "quality_recalls"("batchId");

UPDATE "quality_notices" SET "lastSentAt" = "sentAt";

-- One open recall case per batch.
CREATE UNIQUE INDEX "quality_recalls_open_batch_key" ON "quality_recalls"("batchId") WHERE "status" IN ('PENDING_APPROVAL', 'APPROVED');
