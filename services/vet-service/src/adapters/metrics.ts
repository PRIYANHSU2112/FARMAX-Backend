import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

type Collector = () => Promise<void>;

/**
 * Prometheus metrics of vet-service (`/metrics`, D-68 plugin; never routed by the gateway). Gauges
 * that need I/O are filled by collectors registered by their owners and run once per scrape.
 */
export class VetMetrics {
  readonly registry = new Registry();
  private readonly collectors: Collector[] = [];

  /** Open sockets on this replica, by transport (`socket.io` | `ws`, the legacy chat socket). */
  readonly socketConnections = new Gauge({
    name: 'vet_socket_connections',
    help: 'Open realtime sockets on this replica',
    labelNames: ['transport'] as const,
    registers: [this.registry],
  });

  /** Legacy raw WebSocket users (D-81: remove it after 14 days at 0 once the farmer app moved). */
  readonly legacyConnections = new Gauge({
    name: 'vet_legacy_ws_connections',
    help: 'Open legacy /vet/chat/ws sockets on this replica',
    registers: [this.registry],
  });

  readonly socketEvents = new Counter({
    name: 'vet_socket_events_total',
    help: 'Socket.IO events handled, by type and result',
    labelNames: ['type', 'result'] as const,
    registers: [this.registry],
  });

  readonly ackSeconds = new Histogram({
    name: 'vet_socket_ack_seconds',
    help: 'Time from a Socket.IO event to its ack',
    labelNames: ['type'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1, 2],
    registers: [this.registry],
  });

  /** Realtime outbox rows not yet relayed (lag). Filled per scrape. */
  readonly outboxUnpublished = new Gauge({
    name: 'vet_outbox_unpublished',
    help: 'Realtime outbox rows waiting for the relay',
    registers: [this.registry],
  });

  /** D-81 P4 in-app calls: tokens handed out (ring = caller, answer = callee, rejoin / renew). */
  readonly rtcJoins = new Counter({
    name: 'vet_rtc_joins_total',
    help: 'In-app call tokens issued, by role and kind',
    labelNames: ['role', 'kind'] as const,
    registers: [this.registry],
  });

  /** How calls ended (ENDED, MISSED, DECLINED, BUSY, CANCELLED, FAILED). */
  readonly rtcOutcomes = new Counter({
    name: 'vet_rtc_outcomes_total',
    help: 'In-app calls by final status and mode',
    labelNames: ['status', 'mode'] as const,
    registers: [this.registry],
  });

  /** Ring → answer (server clock). The ≤ 5 s target is ring → media, reported by the app. */
  readonly rtcAnswerSeconds = new Histogram({
    name: 'vet_rtc_answer_seconds',
    help: 'Time from ring to answer',
    buckets: [1, 2, 5, 10, 15, 20, 30, 45, 60],
    registers: [this.registry],
  });

  /** App reports: media setup time, failed joins and moves to a phone call. */
  readonly rtcSetupSeconds = new Histogram({
    name: 'vet_rtc_setup_seconds',
    help: 'Client-reported time from join to media',
    buckets: [0.5, 1, 2, 3, 5, 8, 13, 20],
    registers: [this.registry],
  });

  readonly rtcJoinFailures = new Counter({
    name: 'vet_rtc_join_failures_total',
    help: 'Client-reported failed joins',
    registers: [this.registry],
  });

  readonly rtcPstnFallbacks = new Counter({
    name: 'vet_rtc_pstn_fallbacks_total',
    help: 'Calls moved to a masked phone call',
    registers: [this.registry],
  });

  constructor(serviceName: string) {
    this.registry.setDefaultLabels({ service: serviceName });
    collectDefaultMetrics({ register: this.registry });
  }

  /** Registers an async gauge refresh that runs before each scrape. */
  onScrape(collector: Collector): void {
    this.collectors.push(collector);
  }

  /** Prometheus text format. A failing collector never breaks the scrape. */
  async render(): Promise<string> {
    await Promise.allSettled(this.collectors.map((collect) => collect()));
    return this.registry.metrics();
  }
}
