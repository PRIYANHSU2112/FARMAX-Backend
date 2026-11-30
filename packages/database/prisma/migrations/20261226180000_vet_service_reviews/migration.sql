-- D-63 phase 8: vet-service consultation reviews.

-- CreateTable
CREATE TABLE "vet_reviews" (
    "id" UUID NOT NULL,
    "consultationId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "farmerUserId" UUID NOT NULL,
    "reviewerName" VARCHAR(60) NOT NULL,
    "rating" INTEGER NOT NULL,
    "tags" TEXT[],
    "comment" VARCHAR(500),
    "public" BOOLEAN NOT NULL DEFAULT true,
    "hiddenAt" TIMESTAMP(3),
    "hiddenBy" UUID,
    "hiddenReason" VARCHAR(300),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "vet_reviews_consultationId_key" ON "vet_reviews"("consultationId");

-- CreateIndex
CREATE INDEX "vet_reviews_vetId_createdAt_idx" ON "vet_reviews"("vetId", "createdAt");


-- ── D-63 phase 8 raw SQL ──
ALTER TABLE "vet_reviews" ADD CONSTRAINT "vet_reviews_chk" CHECK ("rating" BETWEEN 1 AND 5 AND cardinality("tags") <= 10);
