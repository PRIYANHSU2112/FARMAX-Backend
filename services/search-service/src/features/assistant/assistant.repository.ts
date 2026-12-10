import type { Tx } from '@farmx/database';
import type { AssistantTurnStatus, Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import type { Item } from '../../adapters/llm.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Block, Intent } from './assistant.tools.js';

/** Turn lease length: longer than the 40 s turn deadline (ASSISTANT_TURN_MS ≤ 55 s). */
export const LEASE_SECONDS = 60;

export interface TurnRow {
  id: string;
  conversationId: string;
  seq: number;
  requestHash: string;
  status: AssistantTurnStatus;
  userText: string;
  replyText: string | null;
  blocks: Block[];
  sideEffects: Intent[];
  createdAt: Date;
  finishedAt: Date | null;
}

export interface FinishData {
  replyText: string;
  blocks: Block[];
  items: Item[];
  provider: string | null;
  model: string | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  latencyMs: number;
}

const TURN_SELECT = {
  id: true,
  conversationId: true,
  seq: true,
  requestHash: true,
  status: true,
  userText: true,
  replyText: true,
  blocks: true,
  sideEffects: true,
  createdAt: true,
  finishedAt: true,
} as const;

const toTurn = (r: Prisma.AssistantTurnGetPayload<{ select: typeof TURN_SELECT }>): TurnRow => ({
  ...r,
  blocks: r.blocks as unknown as Block[],
  sideEffects: r.sideEffects as unknown as Intent[],
});

const json = (value: unknown) => JSON.stringify(value);

/** assistant_conversations + assistant_turns (D-70). Lease and fence SQL is raw (conditional). */
export class AssistantRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  turnByClientId(userId: string, clientMessageId: string): Promise<TurnRow | null> {
    return this.db.assistantTurn
      .findUnique({
        where: { userId_clientMessageId: { userId, clientMessageId } },
        select: TURN_SELECT,
      })
      .then((r) => (r === null ? null : toTurn(r)));
  }

  async ownsConversation(id: string, userId: string): Promise<boolean> {
    return (await this.db.assistantConversation.count({ where: { id, userId } })) === 1;
  }

  /** A new conversation, created already holding the turn lease. */
  async createConversation(userId: string, leaseToken: string): Promise<string> {
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      INSERT INTO assistant_conversations (id, "userId", "turnLeaseToken", "turnLeaseUntil")
      VALUES (${uuidv7()}::uuid, ${userId}::uuid, ${leaseToken}::uuid,
              now() + make_interval(secs => ${LEASE_SECONDS}))
      RETURNING id`;
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('conversation insert returned no row');
    return id;
  }

  /** Takes the lease when free or expired (one turn at a time per conversation). */
  async acquireLease(conversationId: string, userId: string, token: string): Promise<boolean> {
    const n = await this.db.$executeRaw`
      UPDATE assistant_conversations
      SET "turnLeaseToken" = ${token}::uuid,
          "turnLeaseUntil" = now() + make_interval(secs => ${LEASE_SECONDS})
      WHERE id = ${conversationId}::uuid AND "userId" = ${userId}::uuid
        AND ("turnLeaseUntil" IS NULL OR "turnLeaseUntil" < now())`;
    return n === 1;
  }

  /** Fence: still ours → renewed. Run before every cart call. */
  async renewLease(conversationId: string, token: string): Promise<boolean> {
    const n = await this.db.$executeRaw`
      UPDATE assistant_conversations
      SET "turnLeaseUntil" = now() + make_interval(secs => ${LEASE_SECONDS})
      WHERE id = ${conversationId}::uuid AND "turnLeaseToken" = ${token}::uuid`;
    return n === 1;
  }

  async releaseLease(conversationId: string, token: string): Promise<void> {
    await this.db.$executeRaw`
      UPDATE assistant_conversations
      SET "turnLeaseToken" = NULL, "turnLeaseUntil" = NULL, "lastMessageAt" = now()
      WHERE id = ${conversationId}::uuid AND "turnLeaseToken" = ${token}::uuid`;
  }

  /** New turn (caller holds the lease, so `seq` cannot race). null = clientMessageId already used. */
  async insertTurn(t: {
    conversationId: string;
    userId: string;
    clientMessageId: string;
    requestHash: string;
    userText: string;
    policiesHash: string;
  }): Promise<{ id: string; seq: number } | null> {
    const rows = await this.db.$queryRaw<{ id: string; seq: number }[]>`
      INSERT INTO assistant_turns
        (id, "conversationId", "userId", seq, "clientMessageId", "requestHash", "userText", "policiesHash")
      SELECT ${uuidv7()}::uuid, ${t.conversationId}::uuid, ${t.userId}::uuid,
             coalesce(max(seq), 0) + 1, ${t.clientMessageId}::uuid, ${t.requestHash},
             ${t.userText}, ${t.policiesHash}
      FROM assistant_turns WHERE "conversationId" = ${t.conversationId}::uuid
      ON CONFLICT ("userId", "clientMessageId") DO NOTHING
      RETURNING id, seq`;
    return rows[0] ?? null;
  }

  /** A FAILED (or lease-expired RUNNING) turn without intents runs again. */
  async restartTurn(id: string): Promise<void> {
    await this.db.$executeRaw`
      UPDATE assistant_turns SET status = 'RUNNING', attempts = attempts + 1, "errorCode" = NULL
      WHERE id = ${id}::uuid AND status IN ('RUNNING', 'FAILED')`;
  }

  /** Cart-add intent, committed before the cart call. */
  async appendIntent(turnId: string, intent: Intent): Promise<void> {
    await this.db.$executeRaw`
      UPDATE assistant_turns SET "sideEffects" = "sideEffects" || ${json([intent])}::jsonb
      WHERE id = ${turnId}::uuid`;
  }

  async settleIntent(turnId: string, variantId: string, status: Intent['status']): Promise<void> {
    await this.db.$executeRaw`
      UPDATE assistant_turns SET "sideEffects" = (
        SELECT coalesce(jsonb_agg(CASE
          WHEN e->>'variantId' = ${variantId} AND e->>'status' = 'PENDING'
          THEN jsonb_set(e, '{status}', to_jsonb(${status}::text)) ELSE e END), '[]'::jsonb)
        FROM jsonb_array_elements("sideEffects") e)
      WHERE id = ${turnId}::uuid`;
  }

  /** RUNNING → DONE, fenced by the lease token (a takeover by a retry wins). */
  async finishTurn(turnId: string, leaseToken: string, d: FinishData): Promise<boolean> {
    const n = await this.db.$executeRaw`
      UPDATE assistant_turns t SET
        status = 'DONE', "replyText" = ${d.replyText}, blocks = ${json(d.blocks)}::jsonb,
        items = ${json(d.items)}::jsonb, provider = ${d.provider}, model = ${d.model},
        "modelCalls" = ${d.modelCalls}, "inputTokens" = ${d.inputTokens},
        "outputTokens" = ${d.outputTokens}, "cacheReadTokens" = ${d.cacheReadTokens},
        "latencyMs" = ${d.latencyMs}, "finishedAt" = now()
      FROM assistant_conversations c
      WHERE t.id = ${turnId}::uuid AND t.status = 'RUNNING'
        AND c.id = t."conversationId" AND c."turnLeaseToken" = ${leaseToken}::uuid`;
    return n === 1;
  }

  async failTurn(turnId: string, errorCode: string, latencyMs: number): Promise<void> {
    await this.db.$executeRaw`
      UPDATE assistant_turns SET status = 'FAILED', "errorCode" = ${errorCode.slice(0, 60)},
        "latencyMs" = ${latencyMs}, "finishedAt" = now()
      WHERE id = ${turnId}::uuid AND status = 'RUNNING'`;
  }

  /** Replay window: the last `turns` DONE turns before `beforeSeq`, oldest first, as items. */
  async history(conversationId: string, beforeSeq: number, turns: number): Promise<Item[]> {
    const rows = await this.db.assistantTurn.findMany({
      where: { conversationId, status: 'DONE', seq: { lt: beforeSeq } },
      orderBy: { seq: 'desc' },
      take: turns,
      select: { userText: true, items: true },
    });
    return rows
      .reverse()
      .flatMap((r) => [
        { kind: 'user' as const, text: r.userText },
        ...(r.items as unknown as Item[]),
      ]);
  }

  turn(id: string): Promise<TurnRow> {
    return this.db.assistantTurn
      .findUniqueOrThrow({ where: { id }, select: TURN_SELECT })
      .then(toTurn);
  }

  /** Own conversations, newest activity first; cursor = last row's (lastMessageAt, id). */
  async conversations(userId: string, limit: number, after?: { at: Date; id: string }) {
    const rows = await this.db.$queryRaw<
      { id: string; createdAt: Date; lastMessageAt: Date; lastUserText: string | null }[]
    >`
      SELECT c.id, c."createdAt", c."lastMessageAt", t."userText" AS "lastUserText"
      FROM assistant_conversations c
      LEFT JOIN LATERAL (
        SELECT "userText" FROM assistant_turns
        WHERE "conversationId" = c.id ORDER BY seq DESC LIMIT 1) t ON true
      WHERE c."userId" = ${userId}::uuid
        AND (${after?.at ?? null}::timestamp IS NULL
             OR (c."lastMessageAt", c.id) < (${after?.at ?? null}::timestamp, ${after?.id ?? null}::uuid))
      ORDER BY c."lastMessageAt" DESC, c.id DESC
      LIMIT ${limit + 1}`;
    return { rows: rows.slice(0, limit), more: rows.length > limit };
  }

  /** Own turns, newest first; cursor = the oldest seq already shown. */
  async turns(conversationId: string, limit: number, beforeSeq?: number) {
    const rows = await this.db.assistantTurn.findMany({
      where: { conversationId, ...(beforeSeq === undefined ? {} : { seq: { lt: beforeSeq } }) },
      orderBy: { seq: 'desc' },
      take: limit + 1,
      select: TURN_SELECT,
    });
    return { rows: rows.slice(0, limit).map(toTurn), more: rows.length > limit };
  }

  /** Delete own conversation unless a turn holds the lease. 'busy' → 409, 'missing' → 404. */
  async deleteConversation(id: string, userId: string): Promise<'deleted' | 'busy' | 'missing'> {
    const n = await this.db.$executeRaw`
      DELETE FROM assistant_conversations
      WHERE id = ${id}::uuid AND "userId" = ${userId}::uuid
        AND ("turnLeaseUntil" IS NULL OR "turnLeaseUntil" < now())`;
    if (n === 1) return 'deleted';
    return (await this.ownsConversation(id, userId)) ? 'busy' : 'missing';
  }

  /** `user.deleted.v1` (inbox transaction). Turns go with the cascade. */
  async deleteAllForUser(
    userId: string,
    client: Pick<Tx, 'assistantConversation'> = this.db,
  ): Promise<number> {
    return (await client.assistantConversation.deleteMany({ where: { userId } })).count;
  }

  /** Retention: turns older than `days`, then conversations idle that long (5,000 per statement). */
  async purgeOlderThan(days: number): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await this.db.$executeRaw`
        DELETE FROM assistant_turns WHERE id IN (
          SELECT id FROM assistant_turns
          WHERE "createdAt" < now() - make_interval(days => ${days}) LIMIT 5000)`;
      total += n;
      if (n < 5000) break;
    }
    for (;;) {
      const n = await this.db.$executeRaw`
        DELETE FROM assistant_conversations WHERE id IN (
          SELECT id FROM assistant_conversations
          WHERE "lastMessageAt" < now() - make_interval(days => ${days})
            AND ("turnLeaseUntil" IS NULL OR "turnLeaseUntil" < now()) LIMIT 5000)`;
      total += n;
      if (n < 5000) return total;
    }
  }
}
