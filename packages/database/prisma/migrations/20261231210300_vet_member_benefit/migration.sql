-- D-72 vet-service: membership free tele-consults (fee stays the vet's fee; the farmer pays nothing).
ALTER TABLE "consultations" ADD COLUMN "memberBenefit" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "benefitReleasedAt" TIMESTAMP(3);
