import { connect } from 'node:net';

export type ServiceStatus = 'up' | 'degraded' | 'down';
export type InfraStatus = ServiceStatus | 'unknown';
export type CheckStatus = 'up' | 'down';

export interface HealthTarget {
  name: string;
  /** Internal base URL, e.g. `http://auth-service:3001`. */
  url: string;
}

export interface ServiceHealth {
  name: string;
  /** up = live and ready · degraded = live, a dependency is down · down = not answering. */
  status: ServiceStatus;
  live: boolean;
  ready: boolean;
  /** Time of the readiness probe. */
  latencyMs: number;
  /** Readiness checks of the service (postgres, redis, ...), status only. */
  checks: Record<string, CheckStatus>;
}

export interface SystemOverviewData {
  checkedAt: string;
  summary: { total: number; up: number; degraded: number; down: number };
  services: ServiceHealth[];
  infra: {
    postgres: InfraStatus;
    redis: InfraStatus;
    opensearch: InfraStatus;
    rabbitmq: InfraStatus;
  };
}

export interface SystemOverviewOptions {
  targets: readonly HealthTarget[];
  /** RabbitMQ is probed with a TCP connect to its host:port (no service reports it). */
  rabbitmqUrl?: string | undefined;
  /** How long one result is reused. Default 5 s. */
  ttlMs?: number;
  fetch?: typeof fetch;
  tcpProbe?: (host: string, port: number) => Promise<boolean>;
}

const LIVE_TIMEOUT_MS = 1_500;
// Readiness checks themselves time out at 2 s.
const READY_TIMEOUT_MS = 2_500;

interface Probe {
  ok: boolean;
  ms: number;
  body: unknown;
}

const tcpReachable = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(LIVE_TIMEOUT_MS, () => {
      done(false);
    });
    socket.once('connect', () => {
      done(true);
    });
    socket.once('error', () => {
      done(false);
    });
  });

/** Readiness bodies carry `{ checks: { name: 'up' | 'down' } }`; anything else becomes 'down'. */
const checksOf = (body: unknown): Record<string, CheckStatus> => {
  const checks = (body as { checks?: unknown } | null)?.checks;
  if (typeof checks !== 'object' || checks === null) return {};
  return Object.fromEntries(
    Object.entries(checks).map(([name, value]) => [name, value === 'up' ? 'up' : 'down'] as const),
  );
};

/** One dependency over every service that checks it: all up, all down, mixed, or nobody checks it. */
export const rollUp = (services: readonly ServiceHealth[], check: string): InfraStatus => {
  const seen = services.flatMap((s) => (s.checks[check] === undefined ? [] : [s.checks[check]]));
  if (seen.length === 0) return 'unknown';
  if (seen.every((s) => s === 'up')) return 'up';
  return seen.every((s) => s === 'down') ? 'down' : 'degraded';
};

/**
 * One result reused for `ttlMs`; concurrent callers share one in-flight load, so callers cannot
 * multiply the work behind it (health probes, Prometheus queries).
 */
export const cachedLoader = <T>(ttlMs: number, load: () => Promise<T>): (() => Promise<T>) => {
  let cached: { at: number; value: T } | undefined;
  let inflight: Promise<T> | undefined;
  return () => {
    if (cached !== undefined && Date.now() - cached.at < ttlMs)
      return Promise.resolve(cached.value);
    inflight ??= load()
      .then((value) => {
        cached = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
};

/**
 * Health of every FarmX service for the Super Admin page: `/health/live` + `/health/ready` of each
 * upstream in parallel, rolled up per dependency. Cached for `ttlMs` (default 5 s).
 */
export class SystemOverview {
  readonly get: () => Promise<SystemOverviewData>;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: SystemOverviewOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.get = cachedLoader(options.ttlMs ?? 5_000, () => this.build());
  }

  private async build(): Promise<SystemOverviewData> {
    const [probed, rabbitmq] = await Promise.all([
      Promise.all(this.options.targets.map((target) => this.probe(target))),
      this.rabbitmq(),
    ]);
    const self: ServiceHealth = {
      name: 'api-gateway',
      status: 'up',
      live: true,
      ready: true,
      latencyMs: 0,
      checks: {},
    };
    const services = [self, ...probed];
    const count = (status: ServiceStatus) => services.filter((s) => s.status === status).length;
    return {
      checkedAt: new Date().toISOString(),
      summary: {
        total: services.length,
        up: count('up'),
        degraded: count('degraded'),
        down: count('down'),
      },
      services,
      infra: {
        postgres: rollUp(services, 'postgres'),
        redis: rollUp(services, 'redis'),
        opensearch: rollUp(services, 'opensearch'),
        rabbitmq,
      },
    };
  }

  private async probe(target: HealthTarget): Promise<ServiceHealth> {
    const [live, ready] = await Promise.all([
      this.call(`${target.url}/health/live`, LIVE_TIMEOUT_MS),
      this.call(`${target.url}/health/ready`, READY_TIMEOUT_MS),
    ]);
    // Any answer from /health/ready (200 or 503) also proves the process is up.
    const isLive = live?.ok === true || ready !== null;
    const isReady = ready?.ok === true;
    return {
      name: target.name,
      status: isReady ? 'up' : isLive ? 'degraded' : 'down',
      live: isLive,
      ready: isReady,
      latencyMs: ready?.ms ?? live?.ms ?? 0,
      checks: checksOf(ready?.body ?? null),
    };
  }

  /** null = no HTTP answer (refused, DNS, timeout). */
  private async call(url: string, timeoutMs: number): Promise<Probe | null> {
    const started = performance.now();
    try {
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
      const body: unknown = await res.json().catch(() => null);
      return { ok: res.ok, ms: Math.round(performance.now() - started), body };
    } catch {
      return null;
    }
  }

  private async rabbitmq(): Promise<InfraStatus> {
    if (this.options.rabbitmqUrl === undefined) return 'unknown';
    const { hostname, port } = new URL(this.options.rabbitmqUrl);
    const probe = this.options.tcpProbe ?? tcpReachable;
    return (await probe(hostname, Number(port) || 5672)) ? 'up' : 'down';
  }
}
