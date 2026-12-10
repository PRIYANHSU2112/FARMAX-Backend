import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import { type StatsRange, istRange } from '@farmx/common/stats';
import { searchKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { OpenSearchError } from '../../adapters/opensearch.js';
import type { SearchCaller } from '../../middleware/guards.js';
import {
  HYBRID_PIPELINE,
  INDEXES,
  type IndexDef,
  VECTOR_DEPTH,
  aliasOf,
} from '../indexing/index.js';
import {
  type Clause,
  DEFAULT_TYPES,
  type Mode,
  type RequestedMode,
  type SearchType,
  aclFilters,
  decodeCursor,
  encodeCursor,
  indexOfType,
  isIdLike,
  maskQuery,
  normalizeQuery,
  resolveMode,
  searchBody,
  suggestBody,
} from './search.rules.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

interface Hit {
  _id: string;
  _score: number | null;
  _source?: Record<string, unknown>;
}
interface SearchResponse {
  hits: { total?: { value: number }; hits: Hit[] };
}
export interface Suggestion {
  type: SearchType;
  id: string;
  text: string;
}

export interface SearchInput {
  q: string;
  types?: SearchType[];
  mode: RequestedMode;
  limit: number;
  cursor?: string;
}

/** Card of one hit: title / subtitle + the index's public facts (never ACL ids or vectors). */
const toItem = (type: SearchType, hit: Hit) => {
  const { title = null, subtitle = null, ...facts } = hit._source ?? {};
  return { type, id: hit._id, score: hit._score, title, subtitle, facts };
};

const MODE_RANK: Record<Mode, number> = { EXACT: 0, KEYWORD: 1, SEMANTIC: 2, HYBRID: 3 };
const VECTOR_TTL_SECONDS = 7 * 24 * 3600;

/** Unified search (D-66): per-type groups, ACL from the token, hybrid with keyword fallback. */
export class SearchService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'openSearch'
      | 'indexStore'
      | 'embedder'
      | 'redis'
      | 'queryLog'
      | 'searchRepository'
      | 'metrics'
      | 'logger'
      | 'config'
    >,
  ) {}

  /** `log: false` = not in analytics or the caller's history (assistant tool searches, D-70). */
  async search(caller: SearchCaller, input: SearchInput, options: { log?: boolean } = {}) {
    const started = performance.now();
    const { indexStore, metrics, queryLog } = this.deps;
    const q = normalizeQuery(input.q);
    const requested = input.types ?? DEFAULT_TYPES;
    if (input.cursor !== undefined && requested.length !== 1)
      throw new ValidationError([
        { path: 'cursor', message: 'A cursor pages one type: send exactly one `types` value' },
      ]);
    const offset = input.cursor === undefined ? 0 : decodeCursor(input.cursor);
    if (offset === null) throw new ValidationError([{ path: 'cursor', message: 'Invalid cursor' }]);
    // Several types: a few cards each; one type: a full page.
    const size = requested.length === 1 ? input.limit : Math.min(input.limit, 20);
    const idLike = isIdLike(q);

    const groups = requested.flatMap((type) => {
      const filters = aclFilters(caller, type);
      if (filters === null) return []; // not visible to this caller: absent, never an error
      const def = INDEXES[indexOfType(type)];
      const mode = resolveMode(input.mode, def, idLike, indexStore.state(def.name).vectorsReady);
      return [{ type, def, filters, mode }];
    });

    const wantsVector = groups.some((g) => g.mode === 'HYBRID' || g.mode === 'SEMANTIC');
    const vector = wantsVector ? await this.queryVector(q) : null;
    // A vector mode without a usable vector (OpenAI slow / down, index not vector-ready) → keyword.
    const fallsBack = (g: (typeof groups)[number]) =>
      (g.mode === 'HYBRID' || g.mode === 'SEMANTIC') &&
      (vector === null || !indexStore.state(g.def.name).vectorsReady);
    const degraded = groups.some(fallsBack);
    const runs = groups.map((g) => (fallsBack(g) ? { ...g, mode: 'KEYWORD' as const } : g));

    const results = await Promise.all(
      runs.map((g) => this.runOne(g.type, g.def, g.mode, q, vector, g.filters, offset, size)),
    );
    const tookMs = Math.round(performance.now() - started);
    const mode = runs.reduce<Mode>(
      (m, g) => (MODE_RANK[g.mode] > MODE_RANK[m] ? g.mode : m),
      'EXACT',
    );
    metrics.searchLatency.observe({ mode }, tookMs / 1000);
    if (degraded) metrics.degraded.inc();
    if (options.log !== false)
      queryLog.add({
        userId: caller.userId,
        callerType: caller.kind,
        query: maskQuery(q),
        types: [...requested],
        mode,
        resultCount: results.reduce((n, r) => n + r.total, 0),
        tookMs,
        degraded,
        createdAt: new Date(),
      });
    return { groups: results, degraded, tookMs };
  }

  private async runOne(
    type: SearchType,
    def: IndexDef,
    mode: Mode,
    q: string,
    vector: number[] | null,
    filters: Clause[],
    from: number,
    size: number,
  ) {
    const pipeline = mode === 'HYBRID' ? `?search_pipeline=${HYBRID_PIPELINE}` : '';
    const res = await this.query<SearchResponse>(
      `/${aliasOf(def.name)}/_search${pipeline}`,
      searchBody({ def, mode, q, vector, filters, from, size }),
    );
    const hits = res?.hits.hits ?? [];
    const total = res?.hits.total?.value ?? hits.length;
    const next = from + size;
    return {
      type,
      mode,
      total,
      items: hits.map((h) => toItem(type, h)),
      // shortcut: paging stops at 100 results (the hybrid pagination depth); raise VECTOR_DEPTH for deeper lists.
      nextCursor:
        hits.length === size && next < total && next < VECTOR_DEPTH ? encodeCursor(next) : null,
    };
  }

  private async query<T>(path: string, body: Clause): Promise<T | null> {
    try {
      return await this.deps.openSearch.request<T>('POST', path, body, { timeoutMs: 5_000 });
    } catch (err) {
      this.deps.logger.error(
        { err, status: err instanceof OpenSearchError ? err.status : undefined, path },
        'OpenSearch query failed',
      );
      throw new ServiceUnavailableError('Search is temporarily unavailable', { cause: err });
    }
  }

  /**
   * The query vector: Redis cache first (7 days), else OpenAI within EMBED_TIMEOUT_MS. The text
   * is masked before it leaves FarmX. Any failure → null (the caller falls back to keyword).
   */
  private async queryVector(q: string): Promise<number[] | null> {
    const { embedder, redis, config, metrics, logger } = this.deps;
    if (!embedder.enabled) return null;
    const masked = maskQuery(q);
    const key = searchKeys.queryVector(sha256(`${embedder.model}:${embedder.dims}:${masked}`));
    try {
      const cached = await redis.get(key);
      if (cached !== null) return JSON.parse(cached) as number[];
    } catch (err) {
      logger.warn({ err }, 'query vector cache unavailable');
    }
    try {
      const [vector] = await embedder.embed([masked], { timeoutMs: config.EMBED_TIMEOUT_MS });
      if (vector === undefined) return null;
      redis.set(key, JSON.stringify(vector), 'EX', VECTOR_TTL_SECONDS).catch(() => undefined);
      return vector;
    } catch (err) {
      metrics.embedErrors.inc({ use: 'query' });
      logger.warn({ err }, 'query embedding failed; keyword fallback');
      return null;
    }
  }

  /** Title suggestions (products + diseases the caller may see) + own recent queries. Not logged. */
  async suggest(caller: SearchCaller, input: { q: string }) {
    const { redis, searchRepository, logger } = this.deps;
    const q = normalizeQuery(input.q);
    const types: SearchType[] = ['products', 'diseases'];
    const visibility = caller.access?.isGlobal('catalogue.view') === true ? 'staff' : 'public';
    const key = searchKeys.suggest(sha256(`${visibility}:${q}`));
    let titles: Suggestion[] | null = null;
    try {
      const cached = await redis.get(key);
      if (cached !== null) titles = JSON.parse(cached) as Suggestion[];
    } catch (err) {
      logger.warn({ err }, 'suggest cache unavailable');
    }
    if (titles === null) {
      const lists = await Promise.all(
        types.map(async (type) => {
          const res = await this.query<SearchResponse>(
            `/${aliasOf(indexOfType(type))}/_search`,
            suggestBody(q, aclFilters(caller, type) ?? []),
          );
          return (res?.hits.hits ?? []).map((h) => ({
            type,
            id: h._id,
            text: typeof h._source?.title === 'string' ? h._source.title : '',
          }));
        }),
      );
      titles = lists.flat().filter((t) => t.text !== '');
      redis.set(key, JSON.stringify(titles), 'EX', 60).catch(() => undefined);
    }
    const recent =
      caller.userId === null
        ? []
        : (await searchRepository.recent(caller.userId, 20))
            .filter((r) => r.query.startsWith(q))
            .slice(0, 3)
            .map((r) => r.query);
    return { suggestions: titles, recent };
  }

  history(userId: string) {
    return this.deps.searchRepository.recent(userId, 20);
  }

  async clearHistory(userId: string) {
    await this.deps.queryLog.flush(); // rows still in memory belong to the history too
    return { cleared: await this.deps.searchRepository.forget(userId) };
  }

  /** India days, `to` inclusive, ≤ 92 days (validated by `statsQuery`, like every admin stats API). */
  async analytics(input: StatsRange) {
    const { gte, lt } = istRange(input);
    const { totals, byMode, top, zero } = await this.deps.searchRepository.analytics(gte, lt);
    const searches = totals?.searches ?? 0;
    // Percent, one decimal (0–100): the convention of every admin stats API (`*Pct`).
    const pct = (n: number) => (searches === 0 ? 0 : Math.round((n / searches) * 1000) / 10);
    return {
      from: input.from,
      to: input.to,
      searches,
      zeroResultPct: pct(totals?.zeroResults ?? 0),
      degradedPct: pct(totals?.degraded ?? 0),
      latencyMs: { p50: totals?.p50 ?? null, p95: totals?.p95 ?? null },
      byMode: Object.fromEntries(byMode.map((m) => [m.mode, m.n])),
      topQueries: top.map((t) => ({ query: t.query, count: t.n })),
      zeroResultQueries: zero.map((t) => ({ query: t.query, count: t.n })),
    };
  }
}
