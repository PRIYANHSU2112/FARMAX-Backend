-- D-70 search-service assistant: conversations + turns (turn lease, idempotency, cart-add intents).
-- Local (5433) only until the user applies it to Neon.

-- CreateEnum
CREATE TYPE "AssistantTurnStatus" AS ENUM ('RUNNING', 'DONE', 'FAILED');

-- CreateTable
CREATE TABLE "assistant_conversations" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "turnLeaseToken" UUID,
    "turnLeaseUntil" TIMESTAMP(3),
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistant_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_turns" (
    "id" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "clientMessageId" UUID NOT NULL,
    "requestHash" VARCHAR(64) NOT NULL,
    "status" "AssistantTurnStatus" NOT NULL DEFAULT 'RUNNING',
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "userText" VARCHAR(600) NOT NULL,
    "replyText" TEXT,
    "blocks" JSONB NOT NULL DEFAULT '[]',
    "items" JSONB NOT NULL DEFAULT '[]',
    "sideEffects" JSONB NOT NULL DEFAULT '[]',
    "policiesHash" VARCHAR(64) NOT NULL,
    "provider" VARCHAR(20),
    "model" VARCHAR(80),
    "modelCalls" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "latencyMs" INTEGER,
    "errorCode" VARCHAR(60),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "assistant_turns_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "assistant_conversations_userId_lastMessageAt_idx" ON "assistant_conversations"("userId", "lastMessageAt" DESC);

-- CreateIndex
CREATE INDEX "assistant_conversations_lastMessageAt_idx" ON "assistant_conversations"("lastMessageAt");

-- CreateIndex
CREATE INDEX "assistant_turns_createdAt_idx" ON "assistant_turns"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_turns_conversationId_seq_key" ON "assistant_turns"("conversationId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_turns_userId_clientMessageId_key" ON "assistant_turns"("userId", "clientMessageId");

-- AddForeignKey
ALTER TABLE "assistant_turns" ADD CONSTRAINT "assistant_turns_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "assistant_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
