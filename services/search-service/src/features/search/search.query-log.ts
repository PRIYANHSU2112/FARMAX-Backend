import type { Logger } from '@farmx/common/logger';

import type { Metrics } from '../../adapters/metrics.js';
import type { QueryLogRow, SearchRepository } from './search.repository.js';

const FLUSH_ROWS = 200;
const BUFFER_CAP = 5_000;
const RETENTION_DAYS = 180;
/** D-76 #10: the order projection only needs the longest metrics range (92 days). */
const ORDER_RETENTION_DAYS = 92;

/**
 * Batched, async query logging: searches never wait for the insert. Flushes every second or at
 * 200 rows; also runs the daily-ish retention purge (hourly, idempotent across replicas).
 * shortcut: rows still in memory are lost on a crash (analytics only); use an outbox if exact counts matter.
 */
export class QueryLog {
  private buffer: QueryLogRow[] = [];
  private flushing: Promise<void> | undefined;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly deps: { searchRepository: SearchRepository; metrics: Metrics; logger: Logger },
  ) {}

  add(row: QueryLogRow): void {
    if (this.buffer.length >= BUFFER_CAP) {
      this.deps.metrics.queryLogDropped.inc();
      return;
    }
    this.buffer.push(row);
    if (this.buffer.length >= FLUSH_ROWS) void this.flush();
  }

  /** Writes everything buffered (one flush at a time). Tests call it directly. */
  async flush(): Promise<void> {
    while (this.flushing !== undefined) await this.flushing;
    if (this.buffer.length === 0) return;
    const rows = this.buffer.splice(0, this.buffer.length);
    this.flushing = (async () => {
      for (let i = 0; i < rows.length; i += FLUSH_ROWS) {
        try {
          await this.deps.searchRepository.insertLogs(rows.slice(i, i + FLUSH_ROWS));
        } catch (err) {
          this.deps.logger.warn(
            { err, rows: rows.length - i },
            'query log insert failed; rows dropped',
          );
          return;
        }
      }
    })().finally(() => {
      this.flushing = undefined;
    });
    await this.flushing;
  }

  start(retention: boolean): void {
    const every = (ms: number, work: () => Promise<unknown>) => {
      const timer = setInterval(() => {
        work().catch((err: unknown) => {
          this.deps.logger.warn({ err }, 'query log job failed');
        });
      }, ms);
      timer.unref();
      this.timers.push(timer);
    };
    every(1_000, () => this.flush());
    if (retention)
      every(3_600_000, async () => {
        await this.deps.searchRepository.purgeOlderThan(RETENTION_DAYS);
        await this.deps.searchRepository.purgeUserOrders(ORDER_RETENTION_DAYS);
      });
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    await this.flush();
  }
}
