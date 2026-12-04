import { cachedLoader } from './system.service.js';

/** Graph ranges of the System Monitoring page: step = one chart point, window = rate() window. */
export const METRIC_RANGES = {
  '1h': { seconds: 3_600, step: 60, window: '5m' },
  '6h': { seconds: 21_600, step: 300, window: '5m' },
  '24h': { seconds: 86_400, step: 900, window: '15m' },
  '7d': { seconds: 604_800, step: 7_200, window: '2h' },
} as const;

export type MetricRange = keyof typeof METRIC_RANGES;

/** One value per timestamp; null = no data for that point. */
type Series = (number | null)[];

export interface SystemMetricsData {
  /** false = Prometheus not configured or not answering (monitoring profile off). */
  available: boolean;
  range: MetricRange;
  stepSeconds: number;
  /** Unix seconds; every series below has one value per timestamp. */
  timestamps: number[];
  /** Services up at each point (sum of the timeline) out of `total`. */
  services: { up: Series; total: number };
  /** Per service: share of the step it was up (0..1) and uptime % over the range. */
  timeline: { service: string; uptimePct: number | null; points: Series }[];
  /** Requests per second through the gateway. */
  traffic: { success: Series; clientErrors: Series; serverErrors: Series };
  /** 5xx / all requests through the gateway, 0–100. */
  errorRatePct: Series;
  latencyP95Ms: Series;
  /** BullMQ jobs over every queue: waiting (incl. prioritized) and failed. */
  queues: { waiting: Series; failed: Series };
  /** Resident memory of each service now, largest first. */
  memory: { service: string; mb: number }[];
  /** Containers that restarted within the range (3+ = crash loop), most first. */
  restarts: { container: string; restarts: number }[];
}

export interface SystemMetricsOptions {
  /** e.g. `http://prometheus:9090`; unset = not available. */
  prometheusUrl?: string | undefined;
  /** How long one result per range is reused. Default 30 s. */
  ttlMs?: number;
  fetch?: typeof fetch;
  /** Clock (ms), for tests. */
  now?: () => number;
}

interface Row {
  metric?: Record<string, string>;
  values?: [number, string][];
  value?: [number, string];
}

const SVC = 'container_label_com_docker_compose_service';

// Fixed queries per range: nothing from the caller ever reaches PromQL (range is an enum).
const queriesFor = (range: MetricRange) => {
  const { step, window } = METRIC_RANGES[range];
  return {
    timeline: `avg_over_time(up{job="farmx-services"}[${String(step)}s])`,
    traffic: `sum by (class) (label_replace(rate(http_requests_total{service="api-gateway"}[${window}]), "class", "\${1}xx", "status_code", "(.).."))`,
    latency: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="api-gateway"}[${window}])))`,
    waiting: 'sum(redis_key_size{key=~"bull:.+:(wait|prioritized)"})',
    failed: 'sum(redis_key_size{key=~"bull:.+:failed"})',
    memory: 'max by (service) (process_resident_memory_bytes{job="farmx-services"})',
    restarts: `sum by (${SVC}) (changes(container_start_time_seconds{${SVC}!=""}[${range}])) > 0`,
  };
};

const round = (v: number | null, digits: number): number | null =>
  v === null ? null : Math.round(v * 10 ** digits) / 10 ** digits;

/** Sum of the non-null values; null when all are null. */
const sum = (...values: (number | null)[]): number | null =>
  values.some((v) => v !== null) ? values.reduce<number>((a, v) => a + (v ?? 0), 0) : null;

/**
 * History graphs of the Super Admin System Monitoring page from Prometheus: per-service up/down
 * timeline, gateway traffic / p95 / error %, BullMQ jobs, memory and restarts. One cached result
 * per range; any Prometheus failure = `available: false`.
 */
export class SystemMetrics {
  private readonly loaders = new Map<MetricRange, () => Promise<SystemMetricsData>>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: SystemMetricsOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  get(range: MetricRange): Promise<SystemMetricsData> {
    let loader = this.loaders.get(range);
    if (loader === undefined) {
      loader = cachedLoader(this.options.ttlMs ?? 30_000, () => this.load(range));
      this.loaders.set(range, loader);
    }
    return loader();
  }

  private async load(range: MetricRange): Promise<SystemMetricsData> {
    const { seconds, step } = METRIC_RANGES[range];
    const empty: SystemMetricsData = {
      available: false,
      range,
      stepSeconds: step,
      timestamps: [],
      services: { up: [], total: 0 },
      timeline: [],
      traffic: { success: [], clientErrors: [], serverErrors: [] },
      errorRatePct: [],
      latencyP95Ms: [],
      queues: { waiting: [], failed: [] },
      memory: [],
      restarts: [],
    };
    if (this.options.prometheusUrl === undefined) return empty;

    // End on a step boundary, so the axis and the cache stay stable between calls.
    const end = Math.floor(this.now() / 1000 / step) * step;
    const start = end - seconds;
    const n = seconds / step + 1;
    const timestamps = Array.from({ length: n }, (_, i) => start + i * step);
    const align = (row: Row | undefined): Series => {
      const out: Series = new Array<number | null>(n).fill(null);
      for (const [ts, raw] of row?.values ?? []) {
        const i = Math.round((ts - start) / step);
        const value = Number(raw);
        if (i >= 0 && i < n && Number.isFinite(value)) out[i] = value;
      }
      return out;
    };

    const q = queriesFor(range);
    const span = { start: String(start), end: String(end), step: String(step) };
    let rows: [Row[], Row[], Row[], Row[], Row[], Row[], Row[]];
    try {
      rows = await Promise.all([
        this.call('query_range', { query: q.timeline, ...span }),
        this.call('query_range', { query: q.traffic, ...span }),
        this.call('query_range', { query: q.latency, ...span }),
        this.call('query_range', { query: q.waiting, ...span }),
        this.call('query_range', { query: q.failed, ...span }),
        this.call('query', { query: q.memory, time: String(end) }),
        this.call('query', { query: q.restarts, time: String(end) }),
      ]);
    } catch {
      return empty;
    }
    const [
      timelineRows,
      trafficRows,
      latencyRows,
      waitingRows,
      failedRows,
      memoryRows,
      restartRows,
    ] = rows;

    const timeline = timelineRows
      .map((row) => {
        const points = align(row).map((v) => round(v, 3));
        const seen = points.filter((v): v is number => v !== null);
        const uptime =
          seen.length === 0 ? null : (100 * seen.reduce((a, v) => a + v, 0)) / seen.length;
        return { service: row.metric?.service ?? 'unknown', uptimePct: round(uptime, 2), points };
      })
      .sort((a, b) =>
        a.service === 'api-gateway'
          ? -1
          : b.service === 'api-gateway'
            ? 1
            : a.service.localeCompare(b.service),
      );

    const byClass = new Map(trafficRows.map((row) => [row.metric?.class ?? '', align(row)]));
    const at = (cls: string, i: number) => byClass.get(cls)?.[i] ?? null;
    const success = timestamps.map((_, i) => round(sum(at('2xx', i), at('3xx', i)), 3));
    const clientErrors = timestamps.map((_, i) => round(at('4xx', i), 3));
    const serverErrors = timestamps.map((_, i) => round(at('5xx', i), 3));
    const errorRatePct = timestamps.map((_, i) => {
      const total = sum(success[i] ?? null, clientErrors[i] ?? null, serverErrors[i] ?? null);
      if (total === null) return null;
      return total > 0 ? round((100 * (serverErrors[i] ?? 0)) / total, 1) : 0;
    });

    return {
      available: true,
      range,
      stepSeconds: step,
      timestamps,
      services: {
        up: timestamps.map((_, i) => round(sum(...timeline.map((t) => t.points[i] ?? null)), 1)),
        total: timeline.length,
      },
      timeline,
      traffic: { success, clientErrors, serverErrors },
      errorRatePct,
      latencyP95Ms: align(latencyRows[0]).map((v) => (v === null ? null : Math.round(v * 1000))),
      queues: { waiting: align(waitingRows[0]), failed: align(failedRows[0]) },
      memory: memoryRows
        .map((row) => ({
          service: row.metric?.service ?? 'unknown',
          mb: Math.round(Number(row.value?.[1]) / 1_048_576),
        }))
        .filter((m) => Number.isFinite(m.mb))
        .sort((a, b) => b.mb - a.mb),
      restarts: restartRows
        .map((row) => ({
          container: row.metric?.[SVC] ?? 'unknown',
          restarts: Math.round(Number(row.value?.[1])),
        }))
        .filter((r) => Number.isFinite(r.restarts) && r.restarts > 0)
        .sort((a, b) => b.restarts - a.restarts),
    };
  }

  /** One Prometheus API call → result rows. Throws when Prometheus does not answer. */
  private async call(
    path: 'query' | 'query_range',
    params: Record<string, string>,
  ): Promise<Row[]> {
    const url = `${this.options.prometheusUrl ?? ''}/api/v1/${path}?${new URLSearchParams(params).toString()}`;
    const res = await this.fetchFn(url, { signal: AbortSignal.timeout(2_000) });
    if (!res.ok) throw new Error(`Prometheus HTTP ${String(res.status)}`);
    const body = (await res.json()) as { data?: { result?: Row[] } };
    return body.data?.result ?? [];
  }
}
