-- D-78 (D6, C30): count team and pause / resume of a count session. Additive.
ALTER TABLE "warehouse_count_tasks"
  ADD COLUMN "counterIds" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[],
  ADD COLUMN "pausedAt" TIMESTAMP(3),
  ADD COLUMN "pausedBy" UUID,
  ADD COLUMN "pauseReason" VARCHAR(500);
