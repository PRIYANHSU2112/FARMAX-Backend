import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

type Collector = () => Promise<void>;

/**
 * Prometheus metrics of search-service (`/metrics`, never routed by the gateway). Gauges that need
 * a DB or OpenSearch read refresh on scrape (one failing collector never breaks the scrape).
 */
export class Metrics {
  readonly registry = new Registry();
  private readonly collectors: Collector[] = [];

  readonly searchLatency = new Histogram({
    name: 'search_request_seconds',
    help: 'Search latency per effective mode',
    labelNames: ['mode'],
    buckets: [0.01, 0.025, 0.05, 0.08, 0.1, 0.2, 0.4, 0.8, 1.6],
    registers: [this.registry],
  });

  readonly degraded = new Counter({
    name: 'search_degraded_total',
    help: 'Searches answered with keyword because the query vector was unavailable',
    registers: [this.registry],
  });

  readonly embedErrors = new Counter({
    name: 'search_embed_errors_total',
    help: 'OpenAI embedding calls that failed or timed out',
    labelNames: ['use'],
    registers: [this.registry],
  });

  readonly indexed = new Counter({
    name: 'search_index_writes_total',
    help: 'Documents written or deleted in OpenSearch',
    labelNames: ['type', 'op'],
    registers: [this.registry],
  });

  readonly taskFailures = new Counter({
    name: 'search_task_failures_total',
    help: 'Index tasks that failed an attempt',
    labelNames: ['type'],
    registers: [this.registry],
  });

  readonly queryLogDropped = new Counter({
    name: 'search_query_log_dropped_total',
    help: 'Query-log rows dropped because the in-memory buffer was full',
    registers: [this.registry],
  });

  readonly queueDepth = new Gauge({
    name: 'search_tasks',
    help: 'Index tasks per type and status',
    labelNames: ['type', 'status'],
    registers: [this.registry],
  });

  readonly diskUsedRatio = new Gauge({
    name: 'search_opensearch_disk_used_ratio',
    help: 'Highest disk use of any OpenSearch node (alert at 0.85; at ~0.95 indexes turn read-only)',
    registers: [this.registry],
  });

  /** D-70 assistant: whole turn (user waits this long), by how it ended. */
  readonly assistantTurnSeconds = new Histogram({
    name: 'assistant_turn_seconds',
    help: 'Assistant turn latency by outcome (end, refusal, max_tokens, too_many_calls, empty, replay, error)',
    labelNames: ['outcome'],
    buckets: [0.5, 1, 2, 3, 4, 6, 8, 12, 20, 40],
    registers: [this.registry],
  });

  readonly assistantToolCalls = new Counter({
    name: 'assistant_tool_calls_total',
    help: 'Assistant tool calls by tool and outcome',
    labelNames: ['tool', 'outcome'],
    registers: [this.registry],
  });

  readonly assistantLlmErrors = new Counter({
    name: 'assistant_llm_errors_total',
    help: 'Assistant turns that failed on the LLM provider (or the turn deadline)',
    labelNames: ['provider', 'code'],
    registers: [this.registry],
  });

  readonly assistantTokens = new Counter({
    name: 'assistant_tokens_total',
    help: 'LLM tokens of assistant turns (input = uncached incl. cache writes)',
    labelNames: ['kind'],
    registers: [this.registry],
  });

  readonly assistantRefusals = new Counter({
    name: 'assistant_refusals_total',
    help: 'Turns the model refused (after the server-side fallback, when sent)',
    registers: [this.registry],
  });

  constructor(serviceName: string) {
    this.registry.setDefaultLabels({ service: serviceName });
    collectDefaultMetrics({ register: this.registry });
  }

  onScrape(collector: Collector): void {
    this.collectors.push(collector);
  }

  async render(): Promise<string> {
    await Promise.allSettled(this.collectors.map((collect) => collect()));
    return this.registry.metrics();
  }
}
