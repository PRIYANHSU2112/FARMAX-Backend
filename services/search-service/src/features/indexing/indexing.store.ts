import type { Logger } from '@farmx/common/logger';

import type { Embedder } from '../../adapters/embedder.js';
import { type OpenSearch, OpenSearchError } from '../../adapters/opensearch.js';
import {
  HYBRID_PIPELINE,
  INDEXES,
  type IndexDef,
  type IndexName,
  aliasOf,
  indexBody,
  versionedName,
} from './indexing.indexes.js';

export interface IndexState {
  /** Concrete index behind the alias (null = not created yet / OpenSearch not reached). */
  index: string | null;
  /** Vectors usable: key set and the live index was built with the configured model + dims. */
  vectorsReady: boolean;
  /** The code's mappings are newer than the live index → an admin reindex is needed. */
  stale: boolean;
  embeddingModel: string | null;
  embeddingDims: number | null;
}

interface IndexMeta {
  mappingVersion?: number;
  embeddingModel?: string;
  embeddingDims?: number;
}

const UNKNOWN: IndexState = {
  index: null,
  vectorsReady: false,
  stale: false,
  embeddingModel: null,
  embeddingDims: null,
};

/** Hybrid: min-max normalisation, then 0.6 · BM25 + 0.4 · kNN. */
const PIPELINE = {
  description: 'FarmX hybrid search (D-66)',
  phase_results_processors: [
    {
      'normalization-processor': {
        normalization: { technique: 'min_max' },
        combination: { technique: 'arithmetic_mean', parameters: { weights: [0.6, 0.4] } },
      },
    },
  ],
};

export interface WriteResult {
  ok: Set<string>;
  /** Doc id → reason. */
  failed: Map<string, string>;
}

/**
 * The OpenSearch side of indexing: aliases, versions, versioned bulk writes. A replica's view of
 * each alias (vectors ready / stale) is refreshed at boot and every minute.
 */
export class IndexStore {
  private readonly states = new Map<IndexName, IndexState>();

  constructor(
    private readonly deps: { openSearch: OpenSearch; embedder: Embedder; logger: Logger },
  ) {}

  state(name: IndexName): IndexState {
    return this.states.get(name) ?? UNKNOWN;
  }

  /** Pipeline + a v1 index behind each missing alias (idempotent: replicas may race), then refresh. */
  async bootstrap(): Promise<void> {
    const os = this.deps.openSearch;
    await os.request('PUT', `/_search/pipeline/${HYBRID_PIPELINE}`, PIPELINE);
    for (const def of Object.values(INDEXES)) {
      if ((await os.aliasTarget(aliasOf(def.name))) !== null) continue;
      const index = versionedName(def.name, 1);
      await this.create(def, index);
      await os.request('POST', '/_aliases', {
        actions: [{ add: { index, alias: aliasOf(def.name) } }],
      });
      this.deps.logger.info({ index }, 'search index created');
    }
    await this.refresh();
  }

  /** Re-reads every alias target and its `_meta`. */
  async refresh(): Promise<void> {
    const { openSearch: os, embedder } = this.deps;
    for (const def of Object.values(INDEXES)) {
      const index = await os.aliasTarget(aliasOf(def.name));
      if (index === null) {
        this.states.set(def.name, UNKNOWN);
        continue;
      }
      const mapping = await os.request<Record<string, { mappings?: { _meta?: IndexMeta } }>>(
        'GET',
        `/${index}/_mapping`,
      );
      const meta = mapping?.[index]?.mappings?._meta ?? {};
      this.states.set(def.name, {
        index,
        vectorsReady:
          def.vectors &&
          embedder.enabled &&
          meta.embeddingModel === embedder.model &&
          meta.embeddingDims === embedder.dims,
        stale: (meta.mappingVersion ?? 0) < def.mappingVersion,
        embeddingModel: meta.embeddingModel ?? null,
        embeddingDims: meta.embeddingDims ?? null,
      });
    }
  }

  private async create(def: IndexDef, index: string): Promise<void> {
    const { embedder } = this.deps;
    try {
      await this.deps.openSearch.request(
        'PUT',
        `/${index}`,
        indexBody(def, { model: embedder.model, dims: embedder.dims }),
      );
    } catch (err) {
      if (!(err instanceof OpenSearchError && err.type === 'resource_already_exists_exception'))
        throw err;
    }
  }

  /** `_source` fields of existing docs (missing ids are absent from the map). */
  async mget(
    alias: string,
    ids: readonly string[],
    fields: readonly string[],
    signal?: AbortSignal,
  ): Promise<Map<string, Record<string, unknown>>> {
    if (ids.length === 0) return new Map();
    const res = await this.deps.openSearch.request<{
      docs: { _id: string; found?: boolean; _source?: Record<string, unknown> }[];
    }>('POST', `/${alias}/_mget?_source_includes=${fields.join(',')}`, { ids }, { signal });
    return new Map(
      (res?.docs ?? []).flatMap((d) =>
        d.found === true && d._source !== undefined ? [[d._id, d._source] as const] : [],
      ),
    );
  }

  /**
   * Versioned bulk write (`external_gte`, version = owner `asOf`). A 409 (a newer version is
   * already stored) and a 404 on delete (already gone) count as success.
   */
  async write(
    target: string,
    docs: readonly { id: string; source: Record<string, unknown> }[],
    deletes: readonly string[],
    version: number,
    signal?: AbortSignal,
  ): Promise<WriteResult> {
    const meta = (id: string) => ({
      _index: target,
      _id: id,
      version,
      version_type: 'external_gte',
    });
    const lines: unknown[] = [];
    for (const d of docs) lines.push({ index: meta(d.id) }, d.source);
    for (const id of deletes) lines.push({ delete: meta(id) });
    const items = await this.deps.openSearch.bulk(lines, { signal });
    const result: WriteResult = { ok: new Set(), failed: new Map() };
    items.forEach((item, i) => {
      const isDelete = i >= docs.length;
      const fine =
        (item.status >= 200 && item.status < 300) ||
        item.status === 409 ||
        (isDelete && item.status === 404);
      if (fine) result.ok.add(item._id);
      else
        result.failed.set(
          item._id,
          `${item.error?.type ?? item.status}: ${item.error?.reason ?? ''}`,
        );
    });
    return result;
  }

  /** Ids of docs whose `field` holds any of `values` (fan-out). shortcut: ≤ 10,000 ids per call, page with search_after when one product spans more stock rows. */
  async idsByTerms(alias: string, field: string, values: readonly string[]): Promise<string[]> {
    if (values.length === 0) return [];
    const res = await this.deps.openSearch.request<{ hits: { hits: { _id: string }[] } }>(
      'POST',
      `/${alias}/_search`,
      { size: 10_000, _source: false, query: { terms: { [field]: values } } },
    );
    return (res?.hits.hits ?? []).map((h) => h._id);
  }

  /** A new empty version for a reindex: v(N+1); a leftover unaliased copy is recreated. */
  async createNextVersion(def: IndexDef): Promise<{ index: string; previous: string | null }> {
    const os = this.deps.openSearch;
    const previous = await os.aliasTarget(aliasOf(def.name));
    const current = Number(/-v(\d+)$/.exec(previous ?? '')?.[1] ?? 0);
    const index = versionedName(def.name, current + 1);
    await os.request('DELETE', `/${index}`, undefined, { allow404: true });
    await this.create(def, index);
    return { index, previous };
  }

  async exists(index: string): Promise<boolean> {
    return (
      (await this.deps.openSearch.request('HEAD', `/${index}`, undefined, { allow404: true })) !==
      null
    );
  }

  /** Atomic alias move (one `_aliases` call). */
  async swap(def: IndexDef, from: string | null, to: string): Promise<void> {
    const alias = aliasOf(def.name);
    await this.deps.openSearch.request('POST', '/_aliases', {
      actions: [
        ...(from === null || from === to ? [] : [{ remove: { index: from, alias } }]),
        { add: { index: to, alias } },
      ],
    });
  }

  async drop(index: string): Promise<void> {
    await this.deps.openSearch.request('DELETE', `/${index}`, undefined, { allow404: true });
  }

  async count(alias: string): Promise<number | null> {
    const res = await this.deps.openSearch.request<{ count: number }>(
      'GET',
      `/${alias}/_count`,
      undefined,
      { allow404: true },
    );
    return res?.count ?? null;
  }

  /** Highest disk use of any node (0–1). At ~0.95 OpenSearch makes indexes read-only. */
  async diskUsedRatio(): Promise<number | null> {
    const res = await this.deps.openSearch.request<{
      nodes: Record<
        string,
        { fs?: { total?: { total_in_bytes?: number; available_in_bytes?: number } } }
      >;
    }>('GET', '/_nodes/stats/fs');
    const ratios = Object.values(res?.nodes ?? {}).flatMap((n) => {
      const total = n.fs?.total?.total_in_bytes ?? 0;
      const free = n.fs?.total?.available_in_bytes ?? 0;
      return total > 0 ? [1 - free / total] : [];
    });
    return ratios.length === 0 ? null : Math.max(...ratios);
  }

  /** Readiness: cluster not red, and no FarmX index blocked read-only (disk full). */
  async healthCheck(): Promise<void> {
    const os = this.deps.openSearch;
    const health = await os.request<{ status: string }>(
      'GET',
      '/_cluster/health?timeout=2s',
      undefined,
      {
        timeoutMs: 3_000,
      },
    );
    if (health?.status === 'red') throw new Error('OpenSearch cluster is red');
    const blocks = await os.request<Record<string, { settings?: Record<string, string> }>>(
      'GET',
      '/farmx-*/_settings/index.blocks.read_only_allow_delete?flat_settings=true',
      undefined,
      { timeoutMs: 3_000 },
    );
    const blocked = Object.entries(blocks ?? {}).find(
      ([, v]) => v.settings?.['index.blocks.read_only_allow_delete'] === 'true',
    );
    if (blocked !== undefined)
      throw new Error(`OpenSearch index ${blocked[0]} is read-only (disk full)`);
  }
}
