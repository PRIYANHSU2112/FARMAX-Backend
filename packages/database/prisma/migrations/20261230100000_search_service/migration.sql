-- D-66 search-service: index tasks (coalescing, lease-fenced), append-only audit, query log.
-- Local (5433) only until the user applies it to Neon.

-- CreateEnum
CREATE TYPE "SearchTaskType" AS ENUM ('PRODUCT', 'DISEASE', 'WAREHOUSE', 'STOCK', 'ORDER', 'PRESCRIPTION', 'REINDEX');

-- CreateEnum
CREATE TYPE "SearchTaskStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED');

-- CreateEnum
CREATE TYPE "SearchMode" AS ENUM ('EXACT', 'KEYWORD', 'SEMANTIC', 'HYBRID');

-- CreateTable
CREATE TABLE "search_index_tasks" (
    "id" UUID NOT NULL,
    "type" "SearchTaskType" NOT NULL,
    "entityId" VARCHAR(80) NOT NULL,
    "status" "SearchTaskStatus" NOT NULL DEFAULT 'PENDING',
    "generation" INTEGER NOT NULL DEFAULT 1,
    "claimedGeneration" INTEGER,
    "leaseToken" UUID,
    "leaseUntil" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" VARCHAR(500),
    "startedAt" TIMESTAMP(3),
    "progress" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "search_index_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "search_audit_logs" (
    "id" UUID NOT NULL,
    "actorUserId" UUID,
    "action" VARCHAR(60) NOT NULL,
    "targetType" VARCHAR(30) NOT NULL,
    "targetId" VARCHAR(80) NOT NULL,
    "reason" VARCHAR(500),
    "details" JSONB,
    "requestId" VARCHAR(64),
    "ip" VARCHAR(45),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "search_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "search_query_logs" (
    "id" UUID NOT NULL,
    "userId" UUID,
    "callerType" VARCHAR(10) NOT NULL,
    "query" VARCHAR(200) NOT NULL,
    "types" TEXT[],
    "mode" "SearchMode" NOT NULL,
    "resultCount" INTEGER NOT NULL,
    "tookMs" INTEGER NOT NULL,
    "degraded" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "search_query_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "search_index_tasks_type_entityId_key" ON "search_index_tasks"("type", "entityId");

-- CreateIndex
CREATE INDEX "search_index_tasks_status_nextAttemptAt_idx" ON "search_index_tasks"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "search_index_tasks_type_updatedAt_idx" ON "search_index_tasks"("type", "updatedAt");

-- CreateIndex
CREATE INDEX "search_audit_logs_targetType_targetId_at_idx" ON "search_audit_logs"("targetType", "targetId", "at");

-- CreateIndex
CREATE INDEX "search_audit_logs_at_idx" ON "search_audit_logs"("at");

-- CreateIndex
CREATE INDEX "search_query_logs_userId_createdAt_idx" ON "search_query_logs"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "search_query_logs_createdAt_idx" ON "search_query_logs"("createdAt");

-- Append-only audit: rows can be inserted, never changed or deleted.
CREATE OR REPLACE FUNCTION search_audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'search_audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "search_audit_logs_no_update_delete"
  BEFORE UPDATE OR DELETE ON "search_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION search_audit_logs_immutable();
