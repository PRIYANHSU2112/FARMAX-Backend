import type { SearchConfig } from '../config/index.js';

/** A non-2xx OpenSearch answer (status + parsed body). */
export class OpenSearchError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string,
  ) {
    super(message);
  }

  /** `type` of the root cause, e.g. `resource_already_exists_exception`, `cluster_block_exception`. */
  get type(): string | undefined {
    return (this.body as { error?: { type?: string } } | null)?.error?.type;
  }
}

export interface RequestOptions {
  /** Abort (worker lost its lease); combined with the timeout. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 404 → `null` instead of throwing. */
  allow404?: boolean;
}

/** One `_bulk` item answer. */
export interface BulkItem {
  _id: string;
  status: number;
  error?: { type: string; reason?: string };
}

/**
 * Thin JSON client over the OpenSearch REST API (Node fetch keeps connections alive). The service
 * uses a handful of endpoints, so no SDK. An array body is sent as NDJSON (`_bulk`).
 */
export class OpenSearch {
  constructor(private readonly deps: { config: Readonly<SearchConfig> }) {}

  async request<T>(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD',
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<T | null> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
    const ndjson = Array.isArray(body);
    const res = await fetch(`${this.deps.config.OPENSEARCH_URL}${path}`, {
      method,
      headers:
        body === undefined
          ? {}
          : { 'content-type': ndjson ? 'application/x-ndjson' : 'application/json' },
      body:
        body === undefined
          ? undefined
          : ndjson
            ? `${(body as unknown[]).map((line) => JSON.stringify(line)).join('\n')}\n`
            : JSON.stringify(body),
      signal: options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]),
    });
    if (res.status === 404 && options.allow404 === true) {
      await res.body?.cancel();
      return null;
    }
    const text = await res.text();
    const json: unknown = text === '' ? null : JSON.parse(text);
    if (!res.ok)
      throw new OpenSearchError(res.status, json, `OpenSearch ${method} ${path} → ${res.status}`);
    return json as T;
  }

  /** `_bulk` → one item per action (the caller decides which statuses count as success). */
  async bulk(lines: unknown[], options: RequestOptions = {}): Promise<BulkItem[]> {
    if (lines.length === 0) return [];
    const res = await this.request<{ items: Record<string, BulkItem>[] }>('POST', '/_bulk', lines, {
      timeoutMs: 30_000,
      ...options,
    });
    // Each item is `{ <action>: result }` with exactly one key.
    return (res?.items ?? []).flatMap((item) => Object.values(item));
  }

  /** The concrete index behind an alias, or null when the alias does not exist. */
  async aliasTarget(alias: string): Promise<string | null> {
    const res = await this.request<Record<string, unknown>>('GET', `/_alias/${alias}`, undefined, {
      allow404: true,
    });
    return res === null ? null : (Object.keys(res)[0] ?? null);
  }
}
