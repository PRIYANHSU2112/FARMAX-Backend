-- D-81 P4: calls of a consult (attempts per mode, workspace), newest first.
CREATE INDEX CONCURRENTLY "vet_rtc_sessions_consultationId_createdAt_idx" ON "vet_rtc_sessions" ("consultationId", "createdAt");
