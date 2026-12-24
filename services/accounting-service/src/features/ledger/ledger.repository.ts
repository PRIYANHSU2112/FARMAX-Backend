import { type Tx, advisoryXactLock, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import { fromDateColumn, monthOf, toDateColumn } from '../../shared/clock.js';

/** Which lines of one account: all, one party's, or one GSTIN's. */
export interface LedgerScope {
  accountId: string;
  partyId?: string;
  gstin?: string;
}

/** A place in the ledger: everything up to and including `id` on `day` (id 0 = before the day). */
export interface LedgerPosition {
  day: string;
  id: bigint;
}

export interface LedgerRow {
  id: bigint;
  entryDate: Date;
  journalId: string;
  journalNo: string;
  sourceType: string;
  sourceNo: string | null;
  narration: string;
  note: string | null;
  debitPaise: bigint;
  creditPaise: bigint;
  partyId: string | null;
  partyName: string | null;
  gstin: string | null;
  warehouseId: string | null;
  /** The document behind the entry (opens its details). */
  docType: string | null;
  docRef: string | null;
}

/** A balance that goes into the opening balances (+ debit, − credit). */
export interface OpenBalance {
  accountId: string;
  gstin: string | null;
  partyId: string | null;
  paise: number;
}

export interface JournalQuery {
  from?: string;
  to?: string;
  sourceType?: string;
  q?: string;
  cursor?: string;
  limit: number;
}

const lineScope = (s: LedgerScope) => Prisma.sql`l."accountId" = ${s.accountId}::uuid
  ${s.partyId === undefined ? Prisma.empty : Prisma.sql`AND l."partyId" = ${s.partyId}::uuid`}
  ${s.gstin === undefined ? Prisma.empty : Prisma.sql`AND l."gstin" = ${s.gstin}`}`;

/** What one party stands with on an account (+ we owe it, − it owes us). */
export interface PartyOwed {
  partyId: string;
  refId: string | null;
  name: string;
  paise: number;
}

/** Only place that touches acc_journals, acc_journal_lines, acc_opening_keys and the balance tables. */
export class LedgerRepository {
  constructor(private readonly deps: Pick<Cradle, 'db' | 'vouchersRepository'>) {}

  private get db() {
    return this.deps.db;
  }

  // ── posting ──

  /**
   * The gate every posting shares; Rebuild and month lock take it alone (FOR UPDATE). `startsOn` =
   * the day the books begin: what happened before is inside the opening balances. In test books that
   * is so once opening balances are approved.
   */
  async gate(tx: Tx): Promise<{ ledgerMode: string; startsOn: string | null }> {
    const [row] = await tx.$queryRaw<{ ledgerMode: string; booksStartDate: Date | null }[]>`
      SELECT "ledgerMode", "booksStartDate" FROM "acc_settings" WHERE "id" = 1 FOR SHARE`;
    if (row === undefined) throw new Error('acc_settings row is missing');
    const { ledgerMode, booksStartDate } = row;
    const begun =
      booksStartDate !== null &&
      (ledgerMode === 'LIVE' ||
        (await this.deps.vouchersRepository.activeOpening(tx))?.status === 'APPROVED');
    return { ledgerMode, startsOn: begun ? fromDateColumn(booksStartDate) : null };
  }

  /** One posting at a time: continuous numbers need it, and it makes "one fact posts once" race-free. */
  postingLock(tx: Tx): Promise<void> {
    return advisoryXactLock(tx, 'accounting:post');
  }

  /** The newest LOCKED month; nothing posts on or before it. */
  async lockedThrough(tx?: Tx): Promise<string | null> {
    const row = await (tx ?? this.db).accPeriod.findFirst({
      where: { status: 'LOCKED' },
      orderBy: { period: 'desc' },
      select: { period: true },
    });
    return row?.period ?? null;
  }

  bySourceKeys(tx: Tx, sourceKeys: string[]) {
    return tx.accJournal.findMany({
      where: { sourceKey: { in: sourceKeys } },
      select: { id: true, journalNo: true, sourceKey: true },
    });
  }

  // ── opening balances ──

  /** Which of these facts are inside the approved opening balances. */
  async openedKeys(tx: Tx, sourceKeys: readonly string[]): Promise<Set<string>> {
    if (sourceKeys.length === 0) return new Set();
    const rows = await tx.accOpeningKey.findMany({ where: { sourceKey: { in: [...sourceKeys] } } });
    return new Set(rows.map((r) => r.sourceKey));
  }

  /** Remembers every entry before the books begin as inside the opening balances; null = there are none. */
  async keepOpened(tx: Tx, startsOn: string | null): Promise<void> {
    if (startsOn === null) await tx.accOpeningKey.deleteMany();
    else
      await tx.$executeRaw`
        INSERT INTO "acc_opening_keys" ("sourceKey")
        SELECT "sourceKey" FROM "acc_journals" WHERE "entryDate" < ${startsOn}::date ON CONFLICT DO NOTHING`;
  }

  /** How many entries stand before a day, and their total: tells whether the books changed since. */
  async before(tx: Tx | undefined, day: string): Promise<{ entries: number; debitPaise: number }> {
    const r = await (tx ?? this.db).accJournal.aggregate({
      where: { entryDate: { lt: toDateColumn(day) } },
      _count: { _all: true },
      _sum: { totalPaise: true },
    });
    return { entries: r._count._all, debitPaise: Number(r._sum.totalPaise ?? 0) };
  }

  /** System key → account id. */
  async systemAccounts(tx?: Tx): Promise<Map<string, string>> {
    const rows = await (tx ?? this.db).accAccount.findMany({
      where: { systemKey: { not: null } },
      select: { id: true, systemKey: true },
    });
    return new Map(rows.flatMap((r) => (r.systemKey === null ? [] : [[r.systemKey, r.id]])));
  }

  /** One party per (type, refId). A null name / GSTIN never replaces a known one. */
  async putParty(
    tx: Tx,
    p: { type: string; refId: string; name?: string | null; gstin?: string | null },
  ): Promise<string> {
    const name = p.name?.trim().slice(0, 160) ?? null;
    const gstin = p.gstin ?? null;
    const known = await tx.accParty.findUnique({
      where: { type_refId: { type: p.type, refId: p.refId } },
      select: { id: true, name: true, gstin: true },
    });
    if (
      known !== null &&
      (name === null || name === known.name) &&
      (gstin === null || gstin === known.gstin)
    )
      return known.id;
    const placeholder = `${p.type.charAt(0)}${p.type.slice(1).toLowerCase()} ${p.refId.slice(-8)}`;
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "acc_parties" AS a ("id", "type", "refId", "name", "gstin", "updatedAt")
      VALUES (${uuidv7()}::uuid, ${p.type}, ${p.refId}::uuid, COALESCE(${name}, ${placeholder}), ${gstin}, now())
      ON CONFLICT ("type", "refId") DO UPDATE SET
        "name" = COALESCE(${name}, a."name"), "gstin" = COALESCE(${gstin}, a."gstin"), "updatedAt" = now()
      RETURNING a."id"`;
    if (r === undefined) throw new Error('party not written');
    return r.id;
  }

  accounts(tx: Tx | undefined, ids: string[]) {
    return (tx ?? this.db).accAccount.findMany({ where: { id: { in: ids } } });
  }

  parties(tx: Tx | undefined, ids: string[]) {
    return (tx ?? this.db).accParty.findMany({
      where: { id: { in: ids } },
      select: { id: true, type: true, name: true, gstin: true, active: true },
    });
  }

  async insert(
    tx: Tx,
    journals: Prisma.AccJournalCreateManyInput[],
    lines: Prisma.AccJournalLineCreateManyInput[],
  ): Promise<void> {
    await tx.accJournal.createMany({ data: journals });
    await tx.accJournalLine.createMany({ data: lines });
  }

  /**
   * Every balance at the end of the month before `month`: GST per GSTIN, the rest per party with what
   * belongs to nobody on its own line. Income and expense count from `fyMonth`; what is older is
   * profit of earlier years.
   */
  async balancesBefore(tx: Tx | undefined, month: string, fyMonth: string): Promise<OpenBalance[]> {
    const rows = await (tx ?? this.db).$queryRaw<
      (Omit<OpenBalance, 'paise'> & { paise: string })[]
    >`
      WITH a AS (
        SELECT "id", "code", "gstinRequired", "type" IN ('INCOME', 'EXPENSE') AS "yearly" FROM "acc_accounts"
      ), whole AS (
        SELECT b."accountId", CASE WHEN a."gstinRequired" THEN b."gstin" ELSE '' END AS "gstin",
          SUM(b."debitPaise" - b."creditPaise") AS "paise"
        FROM "acc_balances" b JOIN a ON a."id" = b."accountId"
        WHERE b."period" < ${month} AND (NOT a."yearly" OR b."period" >= ${fyMonth}) GROUP BY 1, 2
      ), party AS (
        SELECT b."accountId", b."partyId", SUM(b."debitPaise" - b."creditPaise") AS "paise"
        FROM "acc_party_balances" b JOIN a ON a."id" = b."accountId"
        WHERE b."period" < ${month} AND NOT a."gstinRequired" AND NOT a."yearly" GROUP BY 1, 2
      ), parties AS (SELECT "accountId", SUM("paise") AS "paise" FROM party GROUP BY 1)
      SELECT x."accountId", x."gstin", x."partyId", x."paise"::text AS "paise" FROM (
        SELECT w."accountId", NULLIF(w."gstin", '') AS "gstin", NULL::uuid AS "partyId",
          w."paise" - COALESCE(p."paise", 0) AS "paise"
        FROM whole w LEFT JOIN parties p ON p."accountId" = w."accountId"
        UNION ALL SELECT "accountId", NULL, "partyId", "paise" FROM party
      ) x JOIN a ON a."id" = x."accountId"
      WHERE x."paise" <> 0 ORDER BY a."code", x."gstin", x."partyId"`;
    return rows.map((r) => ({ ...r, paise: Number(r.paise) }));
  }

  /** Clears the TEST books. The database refuses this in LIVE mode, whoever asks. */
  async clear(tx: Tx): Promise<void> {
    await tx.$executeRaw`SELECT set_config('acc.rebuild', 'on', true)`;
    await tx.accJournalLine.deleteMany();
    await tx.accJournal.deleteMany();
    await tx.accBalance.deleteMany();
    await tx.accPartyBalance.deleteMany();
    await tx.accPeriod.deleteMany();
    await tx.accSequence.deleteMany({ where: { kind: 'JV' } });
    await tx.$executeRaw`SELECT set_config('acc.rebuild', 'off', true)`;
  }

  // ── reads ──

  journals(q: JournalQuery) {
    return this.db.accJournal.findMany({
      where: {
        sourceType: q.sourceType,
        entryDate: {
          gte: q.from === undefined ? undefined : toDateColumn(q.from),
          lte: q.to === undefined ? undefined : toDateColumn(q.to),
        },
        ...(q.q === undefined
          ? {}
          : {
              OR: [
                { journalNo: { startsWith: q.q.toUpperCase() } },
                { sourceNo: { startsWith: q.q.toUpperCase() } },
              ],
            }),
      },
      orderBy: [{ entryDate: 'desc' }, { id: 'desc' }],
      ...cursorArgs(q),
    });
  }

  /** With its first lines: opening balances can have thousands. */
  journal(id: string, lines: number) {
    return this.db.accJournal.findUnique({
      where: { id },
      include: {
        _count: { select: { lines: true } },
        lines: {
          orderBy: { lineNo: 'asc' },
          take: lines,
          include: {
            account: { select: { code: true, name: true } },
            party: { select: { name: true, type: true } },
          },
        },
      },
    });
  }

  journalOf(sourceKey: string) {
    return this.db.accJournal.findUnique({
      where: { sourceKey },
      select: { id: true, journalNo: true, entryDate: true },
    });
  }

  account(id: string) {
    return this.db.accAccount.findUnique({
      where: { id },
      select: { id: true, code: true, name: true, type: true },
    });
  }

  /** What we owe on a system account to these owners' records (their id → credits − debits). */
  async owedTo(systemKey: string, refIds: string[]): Promise<Map<string, number>> {
    if (refIds.length === 0) return new Map();
    const rows = await this.db.$queryRaw<{ refId: string; owed: string }[]>`
      SELECT p."refId", SUM(b."creditPaise" - b."debitPaise")::text AS "owed"
      FROM "acc_party_balances" b
      JOIN "acc_accounts" a ON a."id" = b."accountId" AND a."systemKey" = ${systemKey}
      JOIN "acc_parties" p ON p."id" = b."partyId"
      WHERE p."refId" = ANY(${refIds}::uuid[]) GROUP BY p."refId"`;
    return new Map(rows.map((r) => [r.refId, Number(r.owed)]));
  }

  /** Every party with a balance on a system account. */
  async owing(systemKey: string): Promise<PartyOwed[]> {
    const rows = await this.db.$queryRaw<(Omit<PartyOwed, 'paise'> & { paise: string })[]>`
      SELECT p."id" AS "partyId", p."refId", p."name", SUM(b."creditPaise" - b."debitPaise")::text AS "paise"
      FROM "acc_party_balances" b
      JOIN "acc_accounts" a ON a."id" = b."accountId" AND a."systemKey" = ${systemKey}
      JOIN "acc_parties" p ON p."id" = b."partyId"
      GROUP BY p."id" HAVING SUM(b."creditPaise" - b."debitPaise") <> 0`;
    return rows.map((r) => ({ ...r, paise: Number(r.paise) }));
  }

  /** Names of parties, by the owner's id or our own. */
  async namesOf(by: 'refId' | 'partyId', keys: readonly string[]): Promise<Map<string, string>> {
    const ids = keys.filter((k) => k !== '');
    if (ids.length === 0) return new Map();
    const rows = await this.db.accParty.findMany({
      where: by === 'refId' ? { refId: { in: ids } } : { id: { in: ids } },
      select: { id: true, refId: true, name: true },
    });
    return new Map(rows.map((p) => [(by === 'refId' ? p.refId : p.id) ?? p.id, p.name]));
  }

  /** Debits − credits of a system account at the end of a day. */
  async balanceOf(systemKey: string, day: string): Promise<number> {
    const { id } = await this.db.accAccount.findUniqueOrThrow({
      where: { systemKey },
      select: { id: true },
    });
    const at = { day, id: BigInt(Number.MAX_SAFE_INTEGER) };
    const { debit, credit } = await this.cumulative({ accountId: id }, at, null);
    return Number(debit - credit);
  }

  async linePosition(accountId: string, id: bigint): Promise<LedgerPosition | null> {
    const row = await this.db.accJournalLine.findFirst({
      where: { id, accountId },
      select: { entryDate: true },
    });
    return row === null ? null : { day: row.entryDate.toISOString().slice(0, 10), id };
  }

  /**
   * Debits and credits up to a position: whole earlier months from the balance tables, the
   * position's own month from its lines. `floor` = first month counted (income and expense restart
   * every financial year).
   */
  async cumulative(
    s: LedgerScope,
    at: LedgerPosition,
    floor: string | null,
  ): Promise<{ debit: bigint; credit: bigint }> {
    const month = monthOf(at.day);
    const months =
      s.partyId === undefined
        ? Prisma.sql`"acc_balances" b WHERE b."accountId" = ${s.accountId}::uuid ${s.gstin === undefined ? Prisma.empty : Prisma.sql`AND b."gstin" = ${s.gstin}`}`
        : Prisma.sql`"acc_party_balances" b WHERE b."accountId" = ${s.accountId}::uuid AND b."partyId" = ${s.partyId}::uuid`;
    const [row] = await this.db.$queryRaw<{ debit: string; credit: string }[]>`
      SELECT COALESCE(SUM(x.d), 0)::text AS "debit", COALESCE(SUM(x.c), 0)::text AS "credit" FROM (
        SELECT b."debitPaise" AS d, b."creditPaise" AS c FROM ${months}
          AND b."period" < ${month} AND b."period" >= ${floor ?? '0000-00'}
        UNION ALL
        SELECT l."debitPaise", l."creditPaise" FROM "acc_journal_lines" l WHERE ${lineScope(s)}
          AND l."entryDate" >= ${`${month}-01`}::date AND (l."entryDate", l."id") <= (${at.day}::date, ${at.id}::bigint)
      ) x`;
    return { debit: BigInt(row?.debit ?? 0), credit: BigInt(row?.credit ?? 0) };
  }

  lines(s: LedgerScope, after: LedgerPosition, to: string, take: number) {
    return this.db.$queryRaw<LedgerRow[]>`
      SELECT l."id", l."entryDate", l."journalId", j."journalNo", j."sourceType", j."sourceNo", j."narration", l."note",
             l."debitPaise", l."creditPaise", l."partyId", p."name" AS "partyName", l."gstin", l."warehouseId",
             d."type" AS "docType", d."refId" AS "docRef"
      FROM "acc_journal_lines" l
      JOIN "acc_journals" j ON j."id" = l."journalId"
      LEFT JOIN "acc_parties" p ON p."id" = l."partyId"
      LEFT JOIN LATERAL (SELECT x."type", x."refId" FROM "acc_documents" x WHERE x."postKey" = j."sourceKey" LIMIT 1) d ON true
      WHERE ${lineScope(s)} AND (l."entryDate", l."id") > (${after.day}::date, ${after.id}::bigint) AND l."entryDate" <= ${to}::date
      ORDER BY l."entryDate", l."id" LIMIT ${take}`;
  }

  /** Whole books: total debits and credits (they must be equal). */
  async totals(): Promise<{ debit: bigint; credit: bigint }> {
    const r = await this.db.accBalance.aggregate({ _sum: { debitPaise: true, creditPaise: true } });
    return { debit: r._sum.debitPaise ?? 0n, credit: r._sum.creditPaise ?? 0n };
  }
}
