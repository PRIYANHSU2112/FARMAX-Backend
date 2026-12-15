import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { istDay } from '../../adapters/clock.js';

import { VENDOR_VISIBLE } from './agreements.rules.js';

export type AgreementRow = Prisma.VndAgreementGetPayload<object>;

export interface AgreementQuery {
  vendorId?: string;
  status?: string;
  kind?: string;
  cursor?: string;
  limit: number;
}

/** The only place that touches vendor_agreements. */
export class AgreementsRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  find(id: string, tx?: Tx): Promise<AgreementRow | null> {
    return (tx ?? this.db).vndAgreement.findUnique({ where: { id } });
  }

  /** A vendor reads its own sent / decided agreements only (others → null → 404). */
  findForVendor(id: string, vendorId: string): Promise<AgreementRow | null> {
    return this.db.vndAgreement.findFirst({ where: { id, vendorId, status: { in: [...VENDOR_VISIBLE] } } });
  }

  async lock(tx: Tx, id: string): Promise<AgreementRow | null> {
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "vendor_agreements" WHERE "id" = ${id}::uuid FOR UPDATE`);
    return tx.vndAgreement.findUnique({ where: { id } });
  }

  async nextNo(tx: Tx): Promise<string> {
    const period = istDay().slice(2, 7).replace('-', '');
    const [r] = await tx.$queryRaw<{ n: number }[]>`
      INSERT INTO "vendor_sequences" ("kind", "period", "next") VALUES ('VAG', ${period}, 2)
      ON CONFLICT ("kind", "period") DO UPDATE SET "next" = "vendor_sequences"."next" + 1
      RETURNING ("next" - 1)::int AS "n"`;
    return `VAG-${period}-${String(r?.n ?? 1).padStart(5, '0')}`;
  }

  create(tx: Tx, data: Prisma.VndAgreementUncheckedCreateInput): Promise<AgreementRow> {
    return tx.vndAgreement.create({ data });
  }

  update(tx: Tx, id: string, data: Prisma.VndAgreementUncheckedUpdateInput): Promise<AgreementRow> {
    return tx.vndAgreement.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  list(q: AgreementQuery): Promise<AgreementRow[]> {
    return this.db.vndAgreement.findMany({
      where: {
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.kind === undefined ? {} : { kind: q.kind }),
      },
      omit: { clauses: true, rates: true },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    }) as Promise<AgreementRow[]>;
  }

  /** A vendor's agreements (cards), newest term first; at most 100 (a vendor has a handful). */
  vendorList(vendorId: string): Promise<AgreementRow[]> {
    return this.db.vndAgreement.findMany({
      where: { vendorId, status: { in: [...VENDOR_VISIBLE] } },
      omit: { clauses: true, rates: true },
      orderBy: [{ termStart: 'desc' }, { id: 'desc' }],
      take: 100,
    }) as Promise<AgreementRow[]>;
  }

  /** D-79 P6 rate card: the vendor's ACTIVE agreements with their rates (index vendorId, status). */
  activeRates(vendorId: string): Promise<{ id: string; agreementNo: string; rates: unknown }[]> {
    return this.db.vndAgreement.findMany({
      where: { vendorId, status: 'ACTIVE' },
      select: { id: true, agreementNo: true, rates: true },
      orderBy: { id: 'asc' },
      take: 20,
    });
  }

  /** Daily job: SENT past the acceptance window, ACTIVE past the term end (ids only, 500 a pass). */
  async due(today: Date): Promise<{ acceptExpired: string[]; termEnded: string[] }> {
    const [a, t] = await Promise.all([
      this.db.vndAgreement.findMany({ where: { status: 'SENT', acceptBy: { lt: today } }, select: { id: true }, take: 500 }),
      this.db.vndAgreement.findMany({ where: { status: 'ACTIVE', termEnd: { lt: today } }, select: { id: true }, take: 500 }),
    ]);
    return { acceptExpired: a.map((r) => r.id), termEnded: t.map((r) => r.id) };
  }

  /** ACTIVE agreements ending on or before `until` (term-end reminders). */
  endingBy(until: Date): Promise<Pick<AgreementRow, 'id' | 'vendorId' | 'agreementNo' | 'title' | 'termEnd' | 'remindedDays'>[]> {
    return this.db.vndAgreement.findMany({
      where: { status: 'ACTIVE', termEnd: { lte: until } },
      select: { id: true, vendorId: true, agreementNo: true, title: true, termEnd: true, remindedDays: true },
      take: 500,
    });
  }

  /** Reminder band, set once (a parallel job run sends nothing twice). */
  async markReminded(tx: Tx, id: string, band: number): Promise<boolean> {
    const r = await tx.vndAgreement.updateMany({
      where: { id, status: 'ACTIVE', OR: [{ remindedDays: null }, { remindedDays: { gt: band } }] },
      data: { remindedDays: band },
    });
    return r.count > 0;
  }
}
