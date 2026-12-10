import type { Tx } from '@farmx/database';

import type { ReadingRow, ReadingsRepository } from './readings.repository.js';
import { type ReadingStatus, classify } from './readings.rules.js';

export interface ReadingInput {
  custodyId?: string | null;
  visitId?: string | null;
  packageId: string;
  loggerSerial: string;
  stage: 'PICKUP' | 'HANDOVER' | 'DROP';
  currentC: number;
  minC?: number | null;
  maxC?: number | null;
  loggerStarted?: boolean;
  batteryPct?: number | null;
  readAt: string;
  source: 'MANUAL' | 'BLE' | 'NFC';
  photoKey?: string | null;
  photoSha256?: string | null;
}

const num = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));

export const readingView = (r: ReadingRow) => ({
  readingId: r.id,
  packageId: r.packageId,
  loggerSerial: r.loggerSerial,
  stage: r.stage,
  currentC: num(r.currentC),
  minC: num(r.minC),
  maxC: num(r.maxC),
  range: { minC: num(r.rangeMinC), maxC: num(r.rangeMaxC) },
  status: r.status as ReadingStatus,
  loggerStarted: r.loggerStarted,
  batteryPct: r.batteryPct,
  readAt: r.readAt.toISOString(),
  receivedAt: r.receivedAt.toISOString(),
  source: r.source,
});

/**
 * Cold-chain readings (D-67, PRD cold chain 2–8 °C): one per logger per stage, judged against the
 * box range frozen at packing; the range is copied onto the reading (later setting changes never
 * rewrite history).
 */
export class ReadingsService {
  constructor(private readonly deps: { readingsRepository: ReadingsRepository }) {}

  async record(tx: Tx, input: ReadingInput, range: { minC: number | null; maxC: number | null }) {
    const status = classify(
      input.stage,
      { currentC: input.currentC, minC: input.minC ?? null, maxC: input.maxC ?? null },
      range,
    );
    const { row, created } = await this.deps.readingsRepository.insert(tx, {
      custodyId: input.custodyId ?? null,
      visitId: input.visitId ?? null,
      packageId: input.packageId,
      loggerSerial: input.loggerSerial,
      stage: input.stage,
      currentC: input.currentC.toFixed(1),
      minC: input.minC == null ? null : input.minC.toFixed(1),
      maxC: input.maxC == null ? null : input.maxC.toFixed(1),
      rangeMinC: range.minC === null ? null : range.minC.toFixed(1),
      rangeMaxC: range.maxC === null ? null : range.maxC.toFixed(1),
      status,
      loggerStarted: input.loggerStarted ?? true,
      batteryPct: input.batteryPct ?? null,
      readAt: new Date(input.readAt),
      source: input.source,
      photoKey: input.photoKey ?? null,
      photoSha256: input.photoSha256 ?? null,
    });
    return { reading: readingView(row), created };
  }

  async ofCustody(custodyId: string, tx?: Tx) {
    return (await this.deps.readingsRepository.ofCustody(custodyId, tx)).map(readingView);
  }

  /** D-75 W18.12: one trip's readings (its custodies + farm visits), at most 500, oldest first. */
  async ofRefs(custodyIds: readonly string[], visitIds: readonly string[]) {
    return (await this.deps.readingsRepository.ofRefs(custodyIds, visitIds, 500)).map(readingView);
  }

  async ofVisit(visitId: string, tx?: Tx) {
    return (await this.deps.readingsRepository.ofVisit(visitId, tx)).map(readingView);
  }

  /** D-76 #63: readings per delivery visit (excursions, incomplete). */
  async visitStats(
    visitIds: readonly string[],
  ): Promise<{ visitId: string; readings: number; excursions: number; incomplete: number }[]> {
    return this.deps.readingsRepository.visitStats(visitIds);
  }
}
