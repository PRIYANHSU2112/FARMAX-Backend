-- D-81: the requesting vet opened the lab result in the vet app.
ALTER TABLE "vet_lab_bookings" ADD COLUMN "vetSeenAt" TIMESTAMP(3);
