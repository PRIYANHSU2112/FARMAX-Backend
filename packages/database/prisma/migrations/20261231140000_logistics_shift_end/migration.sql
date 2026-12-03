-- D-67 Phase 5: end of shift asks warehouse to complete the trip; while stops are still syncing the
-- request is remembered and retried.
ALTER TABLE "logistics_trip_views" ADD COLUMN "completionRequestedAt" TIMESTAMP(3);
