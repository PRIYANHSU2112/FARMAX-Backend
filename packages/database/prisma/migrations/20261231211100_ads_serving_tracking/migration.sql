-- D-73 Phase 4: serving (product states, conditions, pauses), tracking (events, reach, cells),
-- attribution and leads. Farm rows are kept 180 days (retention job); cells keep no farm ids.
-- CreateEnum
CREATE TYPE "AdEventType" AS ENUM ('IMPRESSION', 'CLICK', 'ADD_TO_CART');

-- CreateEnum
CREATE TYPE "AdAttributionKind" AS ENUM ('AD', 'LEAD');

-- AlterTable
ALTER TABLE "ad_booking_days" ADD COLUMN     "creditedAt" TIMESTAMP(3),
ADD COLUMN     "downMinutes" JSONB,
ADD COLUMN     "recognisedPaise" BIGINT NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ad_bookings" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "completedAt" TIMESTAMP(3),
ADD COLUMN     "conditions" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "dateChangeUsed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "liveAt" TIMESTAMP(3),
ADD COLUMN     "makeGoodOf" UUID,
ADD COLUMN     "pauseCauses" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "pausedFrom" "AdBookingStatus",
ADD COLUMN     "results" JSONB,
ADD COLUMN     "resultsFinalAt" TIMESTAMP(3),
ADD COLUMN     "serveNodeIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "ad_product_states" (
    "variantId" UUID NOT NULL,
    "productId" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "recalled" BOOLEAN NOT NULL DEFAULT false,
    "stockNodeIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "inStock" BOOLEAN NOT NULL DEFAULT true,
    "stockSequence" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_product_states_pkey" PRIMARY KEY ("variantId")
);

-- CreateTable
CREATE TABLE "ad_tracking_events" (
    "id" UUID NOT NULL,
    "bookingId" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "productId" UUID,
    "variantId" UUID,
    "type" "AdEventType" NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_tracking_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_farm_reach_daily" (
    "bookingId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "farmId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "mandalKey" VARCHAR(90) NOT NULL,
    "productionType" VARCHAR(30) NOT NULL,
    "impressions" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "addToCarts" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ad_farm_reach_daily_pkey" PRIMARY KEY ("bookingId","day","farmId")
);

-- CreateTable
CREATE TABLE "ad_delivery_cells" (
    "bookingId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "mandalKey" VARCHAR(90) NOT NULL,
    "productionType" VARCHAR(30) NOT NULL,
    "impressions" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "addToCarts" INTEGER NOT NULL DEFAULT 0,
    "farms" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ad_delivery_cells_pkey" PRIMARY KEY ("bookingId","day","mandalKey","productionType")
);

-- CreateTable
CREATE TABLE "ad_attributions" (
    "id" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "orderNo" VARCHAR(30) NOT NULL,
    "variantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "kind" "AdAttributionKind" NOT NULL,
    "bookingId" UUID,
    "leadId" UUID,
    "quantity" INTEGER NOT NULL,
    "amountPaise" BIGINT NOT NULL,
    "clickedAt" TIMESTAMP(3),
    "orderedAt" TIMESTAMP(3) NOT NULL,
    "reversedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ad_attributions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ad_leads" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "productId" UUID,
    "bookingId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ad_leads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ad_product_states_productId_idx" ON "ad_product_states"("productId");

-- CreateIndex
CREATE INDEX "ad_tracking_events_userId_type_at_idx" ON "ad_tracking_events"("userId", "type", "at");

-- CreateIndex
CREATE INDEX "ad_tracking_events_receivedAt_idx" ON "ad_tracking_events"("receivedAt");

-- CreateIndex
CREATE INDEX "ad_farm_reach_daily_farmId_day_idx" ON "ad_farm_reach_daily"("farmId", "day");

-- CreateIndex
CREATE INDEX "ad_farm_reach_daily_userId_idx" ON "ad_farm_reach_daily"("userId");

-- CreateIndex
CREATE INDEX "ad_farm_reach_daily_day_idx" ON "ad_farm_reach_daily"("day");

-- CreateIndex
CREATE INDEX "ad_delivery_cells_day_idx" ON "ad_delivery_cells"("day");

-- CreateIndex
CREATE INDEX "ad_attributions_bookingId_createdAt_idx" ON "ad_attributions"("bookingId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ad_attributions_orderId_variantId_key" ON "ad_attributions"("orderId", "variantId");

-- CreateIndex
CREATE INDEX "ad_leads_userId_createdAt_idx" ON "ad_leads"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ad_leads_bookingId_idx" ON "ad_leads"("bookingId");
