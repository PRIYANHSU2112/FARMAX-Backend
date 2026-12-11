-- D-77 W15: cases already overdue before the escalation sweep existed count as escalated once,
-- so the first sweep after deploy does not push every old case at the same time.
UPDATE "warehouse_exceptions"
SET "escalationLevel" = 1, "escalatedAt" = now()
WHERE "status" IN ('OPEN', 'IN_REVIEW', 'PENDING_APPROVAL') AND "slaDueAt" < now() AND "escalationLevel" = 0;
