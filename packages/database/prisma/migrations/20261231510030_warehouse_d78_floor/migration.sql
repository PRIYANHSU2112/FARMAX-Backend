-- D-78 C21: expected completion + note on a floor task.
ALTER TABLE "warehouse_floor_tasks" ADD COLUMN "dueAt" TIMESTAMP(3),
ADD COLUMN "note" VARCHAR(500);
