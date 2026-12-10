CREATE UNIQUE INDEX CONCURRENTLY "membership_benefits_tierId_type_uq" ON "membership_benefits"("tierId", "type") WHERE "type" <> 'CUSTOM';
