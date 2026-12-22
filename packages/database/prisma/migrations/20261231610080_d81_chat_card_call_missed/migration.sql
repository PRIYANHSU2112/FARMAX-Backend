-- D-81 P4: chat card for an unanswered call (own file: a new enum value cannot be used in the transaction that adds it).
ALTER TYPE "SystemCardType" ADD VALUE 'CALL_MISSED';
