import { cachedLoader } from './system.service.js';

export interface ApiRoute {
  service: string;
  method: string;
  /** Route pattern, e.g. `/admin/orders/:id` (never ids). */
  route: string;
}

export interface SlowApi extends ApiRoute {
  /** 95% of calls were faster than this (last 15 minutes). */
  p95Ms: number;
  /** Calls in the last 15 minutes. */
  calls: number;
}

export interface ErrorApi extends ApiRoute {
  /** 5xx answers in the last hour. */
  errors: number;
  /** errors / all calls of the route in the last hour, 0–100. */
  errorRatePct: number;
}

export interface TopApisData {
  /** false = Prometheus not configured or not answering (monitoring profile off). */
  available: boolean;
  checkedAt: string;
  slowest: SlowApi[];
  errors: ErrorApi[];
}

export interface TopApisOptions {
  /** e.g. `http://prometheus:9090`; unset = not available. */
  prometheusUrl?: string | undefined;
  /** How long one result is reused. Default 15 s (Prometheus scrapes every 15 s). */
  ttlMs?: number;
  fetch?: typeof fetch;
}

const LIMIT = 10;
// Per service, not the gateway: the gateway only knows URL prefixes (`/v1/admin/orders/*`).
const SERVICES = 'service!="api-gateway"';
const BY = 'service, method, route';
// Fixed queries: nothing from the caller ever reaches PromQL.
const QUERIES = {
  slow: `topk(${String(LIMIT)}, histogram_quantile(0.95, sum by (le, ${BY}) (rate(http_request_duration_seconds_bucket{${SERVICES}}[15m]))) > 0)`,
  calls15m: `sum by (${BY}) (increase(http_request_duration_seconds_count{${SERVICES}}[15m]))`,
  errors: `topk(${String(LIMIT)}, sum by (${BY}) (increase(http_requests_total{${SERVICES},status_code=~"5.."}[1h])) > 0)`,
  calls1h: `sum by (${BY}) (increase(http_requests_total{${SERVICES}}[1h]))`,
};

interface Sample {
  api: ApiRoute;
  value: number;
}

type Samples = Map<string, Sample>;

interface VectorBody {
  data?: { result?: { metric?: Record<string, string>; value?: [number, string] }[] };
}

const keyOf = (api: ApiRoute) => `${api.service} ${api.method} ${api.route}`;

/**
 * The slowest routes and the routes with the most server errors, from Prometheus, for the Super
 * Admin System Monitoring page. Cached for `ttlMs`; any Prometheus failure = `available: false`.
 */
export class TopApis {
  readonly get: () => Promise<TopApisData>;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: TopApisOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.get = cachedLoader(options.ttlMs ?? 15_000, () => this.load());
  }

  private async load(): Promise<TopApisData> {
    const checkedAt = new Date().toISOString();
    const unavailable = { available: false, checkedAt, slowest: [], errors: [] };
    if (this.options.prometheusUrl === undefined) return unavailable;
    let results: [Samples, Samples, Samples, Samples];
    try {
      results = await Promise.all([
        this.query(QUERIES.slow),
        this.query(QUERIES.calls15m),
        this.query(QUERIES.errors),
        this.query(QUERIES.calls1h),
      ]);
    } catch {
      return unavailable;
    }
    const [slow, calls15m, errors, calls1h] = results;
    return {
      available: true,
      checkedAt,
      slowest: [...slow.values()]
        .sort((a, b) => b.value - a.value)
        .map(({ api, value }) => ({
          ...api,
          p95Ms: Math.round(value * 1000),
          calls: Math.round(calls15m.get(keyOf(api))?.value ?? 0),
        })),
      errors: [...errors.values()]
        .sort((a, b) => b.value - a.value)
        .map(({ api, value }) => {
          const total = calls1h.get(keyOf(api))?.value ?? 0;
          return {
            ...api,
            errors: Math.round(value),
            errorRatePct: total > 0 ? Math.round((1000 * value) / total) / 10 : 0,
          };
        }),
    };
  }

  /** Instant query → samples by route; NaN / Inf dropped. Throws when Prometheus does not answer. */
  private async query(promql: string): Promise<Samples> {
    const url = `${this.options.prometheusUrl ?? ''}/api/v1/query?query=${encodeURIComponent(promql)}`;
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) throw new Error(`Prometheus HTTP ${String(res.status)}`);
    const body = (await res.json()) as VectorBody;
    const samples = new Map<string, Sample>();
    for (const { metric = {}, value } of body.data?.result ?? []) {
      const number = Number(value?.[1]);
      if (!Number.isFinite(number)) continue;
      const api = {
        service: metric.service ?? '',
        method: metric.method ?? '',
        route: metric.route ?? '',
      };
      samples.set(keyOf(api), { api, value: number });
    }
    return samples;
  }
}
