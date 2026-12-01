-- D-63 vet-service phase 4: chat (conversations, participants, immutable messages with a gap-free
-- per-conversation seq, attachments) and the transactional realtime outbox. Local / test only.

-- CreateEnum
CREATE TYPE "MessageKind" AS ENUM ('TEXT', 'MEDIA', 'SYSTEM_CARD');

-- CreateEnum
CREATE TYPE "SystemCardType" AS ENUM ('RX_ISSUED', 'CALL_ENDED', 'LAB_UPDATE', 'CONSULT_BOOKED');

-- CreateEnum
CREATE TYPE "ChatRole" AS ENUM ('FARMER', 'VET');

-- CreateEnum
CREATE TYPE "OutboxTarget" AS ENUM ('REALTIME', 'OFFLINE_PUSH');

-- CreateTable
CREATE TABLE "vet_conversations" (
    "id" UUID NOT NULL,
    "farmId" UUID NOT NULL,
    "vetId" UUID NOT NULL,
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "lastMessageAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_conversation_participants" (
    "id" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "role" "ChatRole" NOT NULL,
    "lastDeliveredSeq" INTEGER NOT NULL DEFAULT 0,
    "lastReadSeq" INTEGER NOT NULL DEFAULT 0,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_conversation_participants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_chat_messages" (
    "id" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "senderUserId" UUID,
    "senderRole" "ChatRole",
    "kind" "MessageKind" NOT NULL,
    "body" VARCHAR(4000),
    "cardType" "SystemCardType",
    "card" JSONB,
    "consultationId" UUID,
    "clientMessageId" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_chat_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_chat_attachments" (
    "id" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "kind" "AttachmentKind" NOT NULL,
    "mediaKey" VARCHAR(300) NOT NULL,
    "mime" VARCHAR(100) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "fileName" VARCHAR(200),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_chat_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vet_outbox" (
    "id" UUID NOT NULL,
    "target" "OutboxTarget" NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" VARCHAR(300),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vet_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vet_conversations_vetId_lastMessageAt_idx" ON "vet_conversations"("vetId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "vet_conversations_updatedAt_id_idx" ON "vet_conversations"("updatedAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "vet_conversations_farmId_vetId_key" ON "vet_conversations"("farmId", "vetId");

-- CreateIndex
CREATE INDEX "vet_conversation_participants_userId_updatedAt_idx" ON "vet_conversation_participants"("userId", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "vet_conversation_participants_conversationId_userId_key" ON "vet_conversation_participants"("conversationId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "vet_chat_messages_conversationId_seq_key" ON "vet_chat_messages"("conversationId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "vet_chat_messages_conversationId_senderUserId_clientMessage_key" ON "vet_chat_messages"("conversationId", "senderUserId", "clientMessageId");

-- CreateIndex
CREATE INDEX "vet_chat_attachments_messageId_idx" ON "vet_chat_attachments"("messageId");

-- CreateIndex
CREATE INDEX "vet_outbox_publishedAt_nextAttemptAt_idx" ON "vet_outbox"("publishedAt", "nextAttemptAt");


-- ── raw SQL ──
-- Messages are the clinical chat record: never edited or deleted.
CREATE TRIGGER "vet_chat_messages_append_only"
  BEFORE UPDATE OR DELETE ON "vet_chat_messages"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();
CREATE TRIGGER "vet_chat_attachments_append_only"
  BEFORE UPDATE OR DELETE ON "vet_chat_attachments"
  FOR EACH ROW EXECUTE FUNCTION vet_append_only();

ALTER TABLE "vet_conversations" ADD CONSTRAINT "vet_conversations_seq_chk" CHECK ("lastSeq" >= 0);
ALTER TABLE "vet_conversation_participants" ADD CONSTRAINT "vet_conversation_participants_seq_chk"
  CHECK ("lastDeliveredSeq" >= 0 AND "lastReadSeq" >= 0);
-- A person's message has a sender, a client id and text or files; a system card has neither.
ALTER TABLE "vet_chat_messages" ADD CONSTRAINT "vet_chat_messages_shape_chk" CHECK (
  "seq" >= 1
  AND (
    ("kind" = 'SYSTEM_CARD' AND "senderUserId" IS NULL AND "senderRole" IS NULL
      AND "cardType" IS NOT NULL AND "card" IS NOT NULL AND "clientMessageId" IS NULL)
    OR ("kind" IN ('TEXT', 'MEDIA') AND "senderUserId" IS NOT NULL AND "senderRole" IS NOT NULL
      AND "cardType" IS NULL AND "clientMessageId" IS NOT NULL)
  )
);
ALTER TABLE "vet_chat_attachments" ADD CONSTRAINT "vet_chat_attachments_size_chk" CHECK ("sizeBytes" > 0);
ALTER TABLE "vet_outbox" ADD CONSTRAINT "vet_outbox_attempts_chk" CHECK ("attempts" >= 0);
-- The relay only scans unpublished rows.
CREATE INDEX "vet_outbox_unpublished_idx" ON "vet_outbox" ("nextAttemptAt", "id") WHERE "publishedAt" IS NULL;
