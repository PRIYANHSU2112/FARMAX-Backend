import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { NotFoundError, ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Cradle } from '@fastify/awilix';

import { LlmCallError, TurnDeadlineError, type TurnOutput } from '../../adapters/llm.js';
import type { SearchCaller } from '../../middleware/guards.js';
import { conflict } from '../../middleware/http.js';
import { maskQuery } from '../search/index.js';
import {
  FIXED,
  MAX_POLICIES_BYTES,
  type Policies,
  buildSystemPrompt,
  loadPolicies,
  todayBlock,
} from './assistant.prompt.js';
import type { TurnRow } from './assistant.repository.js';
import {
  DISPLAY_ONLY,
  TOOL_DEFS,
  type TurnCaller,
  TurnTools,
  knownProducts,
} from './assistant.tools.js';

/** The turn lease was taken over (the turn stops; nothing more is written for it). */
export class LeaseLostError extends Error {
  constructor() {
    super('assistant turn lease lost');
  }
}

/** Turns replayed as history (cut at turn boundaries, so every tool call keeps its result). */
const HISTORY_TURNS = 6;
const RETENTION_DAYS = 90;
const APP_NAME = 'FarmX';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const since = (started: number) => Math.round(performance.now() - started);

/** maskQuery (phones, emails, 7+ digit runs) plus UPI handles (`name@okbank`). */
export const maskChat = (text: string): string =>
  maskQuery(text).replace(/[\w.-]{2,}@[a-z]{2,}\b/gi, '#');

export interface SendInput {
  conversationId?: string;
  clientMessageId: string;
  text: string;
}

export interface TurnView {
  conversationId: string;
  turnId: string;
  seq: number;
  text: string;
  blocks: TurnRow['blocks'];
  cartChanged: boolean;
  /** true = the stored reply of an earlier request with this clientMessageId. */
  replayed: boolean;
}

const turnInProgress = () =>
  conflict('TURN_IN_PROGRESS', 'The assistant is still answering the previous message');
const unavailable = () =>
  new ServiceUnavailableError('The assistant could not answer. Please try again.', {
    isOperational: true,
    details: { reason: 'ASSISTANT_UNAVAILABLE', retryable: true },
  });

const view = (t: TurnRow, replayed: boolean): TurnView => ({
  conversationId: t.conversationId,
  turnId: t.id,
  seq: t.seq,
  text: t.replyText ?? '',
  blocks: t.blocks,
  cartChanged: t.sideEffects.some((i) => i.status === 'DONE'),
  replayed,
});

/** Conversation list cursor: the last row's (lastMessageAt, id), base64url JSON. */
const encodeCursor = (at: Date, id: string) =>
  Buffer.from(JSON.stringify([at.toISOString(), id])).toString('base64url');
const decodeCursor = (cursor: string): { at: Date; id: string } => {
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as [string, string];
    const date = new Date(at);
    if (Number.isNaN(date.getTime()) || typeof id !== 'string') throw new Error('bad cursor');
    return { at: date, id };
  } catch {
    throw new ValidationError([{ path: 'cursor', message: 'Invalid cursor' }]);
  }
};

/** The farmer assistant (D-70): one turn per message, tools run as the signed-in user. */
export class AssistantService {
  readonly policies: Policies;
  private readonly system: string;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly deps: Pick<
      Cradle,
      'config' | 'llm' | 'assistantRepository' | 'searchService' | 'appApi' | 'metrics' | 'logger'
    >,
    policies: Policies = loadPolicies(),
  ) {
    this.policies = policies;
    if (!policies.present)
      deps.logger.warn('app-policies.md is missing or empty: policy questions get SUPPORT');
    if (Buffer.byteLength(policies.text) > MAX_POLICIES_BYTES)
      deps.logger.warn('app-policies.md is over 60 KB: move to per-category files (A+)');
    this.system = buildSystemPrompt({
      assistantName: deps.config.ASSISTANT_NAME,
      appName: APP_NAME,
      policies: policies.text,
    });
  }

  async send(caller: TurnCaller, input: SendInput): Promise<TurnView> {
    const { config, llm, assistantRepository: repo } = this.deps;
    if (!config.ASSISTANT_ENABLED || !llm.enabled)
      throw new ServiceUnavailableError('The assistant is turned off', {
        isOperational: true,
        details: { reason: 'ASSISTANT_DISABLED', retryable: false },
      });
    const started = performance.now();
    const userText = maskChat(input.text.trim()).slice(0, 600);
    const requestHash = sha256(JSON.stringify([input.conversationId ?? null, userText]));

    const existing = await repo.turnByClientId(caller.userId, input.clientMessageId);
    if (existing !== null) return this.resume(caller, existing, requestHash, started);

    const token = randomUUID();
    let conversationId = input.conversationId;
    if (conversationId === undefined) {
      conversationId = await repo.createConversation(caller.userId, token);
    } else if (!(await repo.acquireLease(conversationId, caller.userId, token))) {
      if (!(await repo.ownsConversation(conversationId, caller.userId)))
        throw new NotFoundError('Conversation');
      throw turnInProgress();
    }
    const turn = await repo.insertTurn({
      conversationId,
      userId: caller.userId,
      clientMessageId: input.clientMessageId,
      requestHash,
      userText,
      policiesHash: this.policies.hash,
    });
    if (turn === null) {
      // The same clientMessageId won a parallel request (possibly in another new conversation).
      await repo.releaseLease(conversationId, token);
      throw turnInProgress();
    }
    return this.run(caller, { ...turn, conversationId, token, userText }, started);
  }

  /** A retry with a known clientMessageId: replay, refuse, finish safely, or run again. */
  private async resume(
    caller: TurnCaller,
    known: TurnRow,
    requestHash: string,
    started: number,
  ): Promise<TurnView> {
    const { assistantRepository: repo, metrics } = this.deps;
    if (known.requestHash !== requestHash)
      throw new ValidationError([
        { path: 'clientMessageId', message: 'was already used for a different message' },
      ]);
    if (known.status === 'DONE') {
      metrics.assistantTurnSeconds.observe({ outcome: 'replay' }, since(started) / 1000);
      return view(known, true);
    }
    // RUNNING with an expired lease (crashed) or FAILED: take the lease, then re-read.
    const token = randomUUID();
    if (!(await repo.acquireLease(known.conversationId, caller.userId, token)))
      throw turnInProgress();
    const t = await repo.turn(known.id);
    if (t.status === 'DONE') {
      await repo.releaseLease(t.conversationId, token);
      return view(t, true);
    }
    await repo.restartTurn(t.id);
    if (t.sideEffects.length > 0) {
      // A cart add was already attempted: never run it again (missing one add beats adding twice).
      const replyText = FIXED.checkCart(t.userText);
      const blocks = [{ type: 'button' as const, action: 'CHECKOUT' as const }];
      await repo.finishTurn(t.id, token, {
        replyText,
        blocks,
        items: [{ kind: 'assistant', text: replyText, calls: [] }],
        provider: null,
        model: null,
        modelCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        latencyMs: since(started),
      });
      await repo.releaseLease(t.conversationId, token);
      return view(await repo.turn(t.id), false);
    }
    return this.run(
      caller,
      { id: t.id, seq: t.seq, conversationId: t.conversationId, token, userText: t.userText },
      started,
    );
  }

  private async run(
    caller: TurnCaller,
    t: { id: string; seq: number; conversationId: string; token: string; userText: string },
    started: number,
  ): Promise<TurnView> {
    const { config, llm, assistantRepository: repo, appApi, metrics, logger } = this.deps;
    const signal = AbortSignal.timeout(config.ASSISTANT_TURN_MS);
    const deadline = Date.now() + config.ASSISTANT_TURN_MS;
    let tools: TurnTools;
    let out: TurnOutput;
    try {
      const history = await repo.history(t.conversationId, t.seq, HISTORY_TURNS);
      const turnTools = new TurnTools(
        {
          appApi,
          metrics,
          search: (who, q) => this.searchProducts(who, q),
          recordIntent: async (intent) => {
            if (!(await repo.renewLease(t.conversationId, t.token))) throw new LeaseLostError();
            await repo.appendIntent(t.id, intent);
          },
          settleIntent: (variantId, status) => repo.settleIntent(t.id, variantId, status),
        },
        caller,
        knownProducts(history),
        signal,
      );
      tools = turnTools;
      out = await llm.runTurn({
        system: this.system,
        today: todayBlock(),
        history: [...history, { kind: 'user', text: t.userText }],
        tools: TOOL_DEFS,
        exec: (call) => turnTools.exec(call),
        displayOnly: DISPLAY_ONLY,
        signal,
        deadline,
      });
    } catch (err) {
      const code =
        err instanceof LlmCallError
          ? err.code
          : err instanceof TurnDeadlineError
            ? 'TURN_DEADLINE'
            : err instanceof LeaseLostError
              ? 'LEASE_LOST'
              : 'TURN_ERROR';
      const ms = since(started);
      await repo.failTurn(t.id, code, ms).catch(() => undefined);
      await repo.releaseLease(t.conversationId, t.token).catch(() => undefined);
      metrics.assistantLlmErrors.inc({ provider: llm.provider, code });
      metrics.assistantTurnSeconds.observe({ outcome: 'error' }, ms / 1000);
      // Never the message text: only the code and the error class.
      logger.warn(
        { code, turnId: t.id, error: err instanceof Error ? err.name : 'unknown' },
        'assistant turn failed',
      );
      if (code === 'TURN_ERROR') logger.error({ err }, 'assistant turn crashed');
      throw unavailable();
    }

    let replyText = out.text;
    const items = [...out.items];
    if (out.stop !== 'end') {
      replyText = FIXED.sorry(t.userText);
      items.push({ kind: 'assistant', text: replyText, calls: [] });
      tools.addButton('SUPPORT');
      if (out.stop === 'refusal') metrics.assistantRefusals.inc();
    }
    const ms = since(started);
    metrics.assistantTokens.inc({ kind: 'input' }, out.usage.input);
    metrics.assistantTokens.inc({ kind: 'output' }, out.usage.output);
    metrics.assistantTokens.inc({ kind: 'cache_read' }, out.usage.cacheRead);
    const finished = await repo.finishTurn(t.id, t.token, {
      replyText,
      blocks: tools.blocks,
      items,
      provider: llm.provider,
      model: out.model,
      modelCalls: out.usage.calls,
      inputTokens: out.usage.input,
      outputTokens: out.usage.output,
      cacheReadTokens: out.usage.cacheRead,
      latencyMs: ms,
    });
    await repo.releaseLease(t.conversationId, t.token);
    if (!finished) throw unavailable(); // a retry took the turn over
    metrics.assistantTurnSeconds.observe({ outcome: out.stop }, ms / 1000);
    return {
      conversationId: t.conversationId,
      turnId: t.id,
      seq: t.seq,
      text: replyText,
      blocks: tools.blocks,
      cartChanged: tools.cartChanged,
      replayed: false,
    };
  }

  /** Product search for the tool: customer ACL, not logged as the user's own search. */
  private async searchProducts(caller: SearchCaller, q: string) {
    const res = await this.deps.searchService.search(
      caller,
      { q, types: ['products'], mode: 'auto', limit: 8 },
      { log: false },
    );
    return { items: res.groups[0]?.items ?? [] };
  }

  async conversations(
    userId: string,
    query: { cursor?: string; limit: number },
  ): Promise<
    Paginated<{ id: string; createdAt: Date; lastMessageAt: Date; lastUserText: string | null }>
  > {
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
    const { rows, more } = await this.deps.assistantRepository.conversations(
      userId,
      query.limit,
      after,
    );
    const last = rows.at(-1);
    return {
      items: rows,
      nextCursor: more && last !== undefined ? encodeCursor(last.lastMessageAt, last.id) : null,
      limit: query.limit,
    };
  }

  async messages(
    userId: string,
    conversationId: string,
    query: { cursor?: number; limit: number },
  ) {
    const repo = this.deps.assistantRepository;
    if (!(await repo.ownsConversation(conversationId, userId)))
      throw new NotFoundError('Conversation');
    const { rows, more } = await repo.turns(conversationId, query.limit, query.cursor);
    const last = rows.at(-1);
    return {
      items: rows.map((t) => ({
        turnId: t.id,
        seq: t.seq,
        status: t.status,
        userText: t.userText,
        text: t.replyText,
        blocks: t.blocks,
        createdAt: t.createdAt,
        finishedAt: t.finishedAt,
      })),
      nextCursor: more && last !== undefined ? String(last.seq) : null,
      limit: query.limit,
    };
  }

  async deleteConversation(userId: string, conversationId: string) {
    const outcome = await this.deps.assistantRepository.deleteConversation(conversationId, userId);
    if (outcome === 'missing') throw new NotFoundError('Conversation');
    if (outcome === 'busy') throw turnInProgress();
    return { deleted: true };
  }

  /** Hourly retention purge (idempotent across replicas). */
  start(retention: boolean): void {
    if (!retention) return;
    this.timer = setInterval(() => {
      this.deps.assistantRepository.purgeOlderThan(RETENTION_DAYS).catch((err: unknown) => {
        this.deps.logger.warn({ err }, 'assistant retention purge failed');
      });
    }, 3_600_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }
}
