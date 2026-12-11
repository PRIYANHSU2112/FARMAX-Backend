-- D-77 W17: order returns + credit-note requests.

-- CreateEnum
CREATE TYPE "OrderReturnType" AS ENUM ('CUSTOMER_RETURN', 'RTO');

-- CreateEnum
CREATE TYPE "OrderReturnStatus" AS ENUM ('REQUESTED', 'APPROVED', 'PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED', 'INSPECTED', 'SETTLEMENT_PENDING', 'SETTLED', 'CLOSED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CreditNoteRequestStatus" AS ENUM ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CreditNoteMode" AS ENUM ('REFUND', 'CREDIT_ONLY');

-- CreateTable
CREATE TABLE "order_returns" (
    "id" UUID NOT NULL,
    "returnNo" VARCHAR(20) NOT NULL,
    "type" "OrderReturnType" NOT NULL,
    "status" "OrderReturnStatus" NOT NULL DEFAULT 'REQUESTED',
    "orderId" UUID NOT NULL,
    "orderNo" VARCHAR(20) NOT NULL,
    "shipmentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "expectId" UUID,
    "whVersion" INTEGER NOT NULL DEFAULT -1,
    "whStatus" VARCHAR(20),
    "reasonCode" VARCHAR(30) NOT NULL,
    "remarks" VARCHAR(500),
    "biological" BOOLEAN NOT NULL DEFAULT false,
    "integrityNote" VARCHAR(500),
    "requestedBy" UUID,
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "settledAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "closedBy" UUID,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_returns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "order_return_lines" (
    "returnId" UUID NOT NULL,
    "orderLineNo" INTEGER NOT NULL,
    "variantId" UUID NOT NULL,
    "sku" VARCHAR(40) NOT NULL,
    "name" VARCHAR(250) NOT NULL,
    "qty" INTEGER NOT NULL,
    "receivedQty" INTEGER NOT NULL DEFAULT 0,
    "acceptedQty" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "order_return_lines_pkey" PRIMARY KEY ("returnId","orderLineNo")
);

-- CreateTable
CREATE TABLE "order_credit_note_requests" (
    "id" UUID NOT NULL,
    "requestNo" VARCHAR(20) NOT NULL,
    "status" "CreditNoteRequestStatus" NOT NULL DEFAULT 'DRAFT',
    "mode" "CreditNoteMode" NOT NULL,
    "orderId" UUID NOT NULL,
    "orderNo" VARCHAR(20) NOT NULL,
    "shipmentId" UUID NOT NULL,
    "returnId" UUID,
    "reasonCode" VARCHAR(30) NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "lines" JSONB NOT NULL,
    "estimatePaise" BIGINT NOT NULL,
    "creditOutcome" VARCHAR(12),
    "creditNoteNo" VARCHAR(16),
    "creditNotePaise" BIGINT,
    "refundPaise" BIGINT,
    "makerId" UUID NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "decidedBy" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionNote" VARCHAR(500),
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "order_credit_note_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "order_returns_returnNo_key" ON "order_returns"("returnNo");

-- CreateIndex
CREATE UNIQUE INDEX "order_returns_expectId_key" ON "order_returns"("expectId");

-- CreateIndex
CREATE INDEX "order_returns_status_createdAt_id_idx" ON "order_returns"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "order_returns_createdAt_id_idx" ON "order_returns"("createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "order_returns_orderId_idx" ON "order_returns"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "order_credit_note_requests_requestNo_key" ON "order_credit_note_requests"("requestNo");

-- CreateIndex
CREATE INDEX "order_credit_note_requests_status_createdAt_id_idx" ON "order_credit_note_requests"("status", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "order_credit_note_requests_createdAt_id_idx" ON "order_credit_note_requests"("createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "order_credit_note_requests_orderId_idx" ON "order_credit_note_requests"("orderId");

-- CreateIndex
CREATE INDEX "order_credit_note_requests_returnId_idx" ON "order_credit_note_requests"("returnId");

-- AddForeignKey
ALTER TABLE "order_return_lines" ADD CONSTRAINT "order_return_lines_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "order_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One open credit-note request per return (DRAFT / PENDING_APPROVAL).
CREATE UNIQUE INDEX "order_credit_note_requests_open_return_key" ON "order_credit_note_requests"("returnId") WHERE "returnId" IS NOT NULL AND "status" IN ('DRAFT', 'PENDING_APPROVAL');
