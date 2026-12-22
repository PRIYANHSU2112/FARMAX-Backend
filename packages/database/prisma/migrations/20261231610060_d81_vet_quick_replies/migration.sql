-- D-81 vet app quick replies (one row per vet; the admin default list until the vet saves).
CREATE TABLE "vet_quick_replies" (
  "vetId" UUID NOT NULL,
  "items" JSONB NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "vet_quick_replies_pkey" PRIMARY KEY ("vetId")
);
