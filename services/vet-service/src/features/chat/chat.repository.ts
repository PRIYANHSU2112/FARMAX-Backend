import type { Tx } from '@farmx/database';
import type { Database, Prisma } from '@farmx/database/client';

import type { ChatRole } from './chat.types.js';

export type ConversationRow = NonNullable<Awaited<ReturnType<ChatRepository['conversationById']>>>;
export type ParticipantRow = NonNullable<Awaited<ReturnType<ChatRepository['participant']>>>;
export type MessageRow = Awaited<ReturnType<ChatRepository['messages']>>[number];

const MESSAGE_SELECT = {
  id: true,
  conversationId: true,
  seq: true,
  senderUserId: true,
  senderRole: true,
  kind: true,
  body: true,
  cardType: true,
  card: true,
  consultationId: true,
  clientMessageId: true,
  createdAt: true,
} as const;

/** `vet_conversations`, participants, messages and their attachments. */
export class ChatRepository {
  constructor(private readonly deps: { db: Database }) {}

  private client(tx?: Tx) {
    return tx ?? this.deps.db;
  }

  conversationById(id: string, tx?: Tx) {
    return this.client(tx).conversation.findUnique({ where: { id } });
  }

  conversationsByIds(ids: readonly string[]) {
    return this.deps.db.conversation.findMany({ where: { id: { in: [...ids] } } });
  }

  /** Get-or-create of the (farm, vet) conversation without aborting the transaction on a race. */
  async ensureConversation(tx: Tx, farmId: string, vetId: string) {
    await tx.$executeRaw`
      INSERT INTO "vet_conversations" ("id", "farmId", "vetId", "updatedAt")
      VALUES (gen_random_uuid(), ${farmId}::uuid, ${vetId}::uuid, now())
      ON CONFLICT ("farmId", "vetId") DO NOTHING`;
    return tx.conversation.findUniqueOrThrow({ where: { farmId_vetId: { farmId, vetId } } });
  }

  async ensureParticipant(tx: Tx, conversationId: string, userId: string, role: ChatRole) {
    await tx.$executeRaw`
      INSERT INTO "vet_conversation_participants" ("id", "conversationId", "userId", "role", "updatedAt")
      VALUES (gen_random_uuid(), ${conversationId}::uuid, ${userId}::uuid, ${role}::"ChatRole", now())
      ON CONFLICT ("conversationId", "userId") DO NOTHING`;
  }

  participant(conversationId: string, userId: string, tx?: Tx) {
    return this.client(tx).conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
    });
  }

  participantsOf(conversationId: string, tx?: Tx) {
    return this.client(tx).conversationParticipant.findMany({ where: { conversationId } });
  }

  /** The caller's active conversations (newest activity first). */
  participationsOf(userId: string, role: ChatRole) {
    return this.deps.db.conversationParticipant.findMany({
      where: { userId, role, revokedAt: null },
      select: { conversationId: true, lastReadSeq: true, lastDeliveredSeq: true },
    });
  }

  /** Farmer users of a farm's conversations (access re-check when the farm changes). */
  async farmerUsersOfFarm(farmId: string): Promise<string[]> {
    const convs = await this.deps.db.conversation.findMany({
      where: { farmId },
      select: { id: true },
    });
    if (convs.length === 0) return [];
    const rows = await this.deps.db.conversationParticipant.findMany({
      where: { conversationId: { in: convs.map((c) => c.id) }, role: 'FARMER' },
      select: { userId: true },
      distinct: ['userId'],
    });
    return rows.map((r) => r.userId);
  }

  /** The conversation row under FOR UPDATE (serialises seq allocation + clientMessageId replay). */
  async lockConversation(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "vet_conversations" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows.length === 1;
  }

  /** Gap-free seq: lastSeq + 1 (the caller holds the row lock). */
  async nextSeq(tx: Tx, id: string): Promise<number> {
    const rows = await tx.$queryRaw<{ lastSeq: number }[]>`
      UPDATE "vet_conversations"
      SET "lastSeq" = "lastSeq" + 1, "lastMessageAt" = now(), "updatedAt" = now()
      WHERE "id" = ${id}::uuid RETURNING "lastSeq"`;
    const seq = rows[0]?.lastSeq;
    if (seq === undefined) throw new Error('conversation vanished');
    return seq;
  }

  messageByClientId(tx: Tx, conversationId: string, senderUserId: string, clientMessageId: string) {
    return tx.chatMessage.findUnique({
      where: {
        conversationId_senderUserId_clientMessageId: {
          conversationId,
          senderUserId,
          clientMessageId,
        },
      },
      select: MESSAGE_SELECT,
    });
  }

  createMessage(tx: Tx, data: Prisma.ChatMessageUncheckedCreateInput) {
    return tx.chatMessage.create({ data, select: MESSAGE_SELECT });
  }

  createAttachments(tx: Tx, rows: Prisma.ChatAttachmentCreateManyInput[]) {
    return rows.length === 0
      ? Promise.resolve({ count: 0 })
      : tx.chatAttachment.createMany({ data: rows });
  }

  /** Monotonic receipts (GREATEST, clamped to lastSeq by the caller). */
  async bumpReceipts(
    tx: Tx,
    conversationId: string,
    userId: string,
    delivered: number,
    read: number,
  ): Promise<{ before: { d: number; r: number }; after: { d: number; r: number } } | null> {
    const prev = await tx.$queryRaw<{ d: number; r: number }[]>`
      SELECT "lastDeliveredSeq" AS d, "lastReadSeq" AS r FROM "vet_conversation_participants"
      WHERE "conversationId" = ${conversationId}::uuid AND "userId" = ${userId}::uuid FOR UPDATE`;
    const before = prev[0];
    if (before === undefined) return null;
    const rows = await tx.$queryRaw<{ d: number; r: number }[]>`
      UPDATE "vet_conversation_participants"
      SET "lastDeliveredSeq" = GREATEST("lastDeliveredSeq", ${delivered}, ${read}),
          "lastReadSeq" = GREATEST("lastReadSeq", ${read}),
          "updatedAt" = now()
      WHERE "conversationId" = ${conversationId}::uuid AND "userId" = ${userId}::uuid
      RETURNING "lastDeliveredSeq" AS d, "lastReadSeq" AS r`;
    const after = rows[0];
    return after === undefined ? null : { before, after };
  }

  touchConversation(tx: Tx, id: string) {
    return tx.conversation.update({ where: { id }, data: { updatedAt: new Date() } });
  }

  /** History page: after a seq (ascending), before a seq or the latest (both returned ascending). */
  async messages(
    conversationId: string,
    q: { afterSeq?: number; beforeSeq?: number; take: number },
  ) {
    if (q.afterSeq !== undefined)
      return this.deps.db.chatMessage.findMany({
        where: { conversationId, seq: { gt: q.afterSeq } },
        orderBy: { seq: 'asc' },
        take: q.take,
        select: MESSAGE_SELECT,
      });
    const rows = await this.deps.db.chatMessage.findMany({
      where: { conversationId, ...(q.beforeSeq === undefined ? {} : { seq: { lt: q.beforeSeq } }) },
      orderBy: { seq: 'desc' },
      take: q.take,
      select: MESSAGE_SELECT,
    });
    return rows.reverse();
  }

  attachmentsOf(messageIds: readonly string[]) {
    if (messageIds.length === 0) return Promise.resolve([]);
    return this.deps.db.chatAttachment.findMany({
      where: { messageId: { in: [...messageIds] } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        messageId: true,
        kind: true,
        mediaKey: true,
        mime: true,
        sizeBytes: true,
        fileName: true,
      },
    });
  }

  /** The last message of each conversation (list previews). */
  lastMessages(convs: readonly { id: string; lastSeq: number }[]) {
    const withMessages = convs.filter((c) => c.lastSeq > 0);
    if (withMessages.length === 0) return Promise.resolve([]);
    return this.deps.db.chatMessage.findMany({
      where: { OR: withMessages.map((c) => ({ conversationId: c.id, seq: c.lastSeq })) },
      select: MESSAGE_SELECT,
    });
  }

  /** Conversations of these ids changed after the keyset (updatedAt, id), oldest first. */
  changedSince(ids: readonly string[], after: { at: Date; id: string } | null, take: number) {
    if (ids.length === 0) return Promise.resolve([]);
    return this.deps.db.conversation.findMany({
      where: {
        id: { in: [...ids] },
        ...(after === null
          ? {}
          : {
              OR: [{ updatedAt: { gt: after.at } }, { updatedAt: after.at, id: { gt: after.id } }],
            }),
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      take,
    });
  }
}
