-- D-78 D12 free-form team task.
CREATE TABLE "warehouse_team_tasks" (
    "id" UUID NOT NULL,
    "taskNo" VARCHAR(20) NOT NULL,
    "warehouseId" UUID NOT NULL,
    "title" VARCHAR(160) NOT NULL,
    "description" VARCHAR(1000),
    "items" JSONB NOT NULL DEFAULT '[]',
    "documents" JSONB NOT NULL DEFAULT '[]',
    "refNo" VARCHAR(40),
    "assigneeId" UUID,
    "priority" VARCHAR(10) NOT NULL DEFAULT 'STANDARD',
    "status" VARCHAR(12) NOT NULL DEFAULT 'OPEN',
    "dueAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "completedBy" UUID,
    "cancelledAt" TIMESTAMP(3),
    "cancelledBy" UUID,
    "cancelReason" VARCHAR(500),
    "createKey" VARCHAR(64),
    "createdBy" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "warehouse_team_tasks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "warehouse_team_tasks_status_check" CHECK ("status" IN ('OPEN', 'IN_PROGRESS', 'NEEDS_REVIEW', 'DONE', 'CANCELLED')),
    CONSTRAINT "warehouse_team_tasks_priority_check" CHECK ("priority" IN ('URGENT', 'HIGH', 'STANDARD'))
);

CREATE UNIQUE INDEX "warehouse_team_tasks_taskNo_key" ON "warehouse_team_tasks"("taskNo");
CREATE UNIQUE INDEX "warehouse_team_tasks_createKey_key" ON "warehouse_team_tasks"("createKey");
CREATE INDEX "warehouse_team_tasks_warehouseId_status_dueAt_idx" ON "warehouse_team_tasks"("warehouseId", "status", "dueAt");
CREATE INDEX "warehouse_team_tasks_assigneeId_status_idx" ON "warehouse_team_tasks"("assigneeId", "status");
