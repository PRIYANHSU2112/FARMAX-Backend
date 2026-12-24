import { ValidationError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { FileContent, StoredFile } from '../../adapters/media.js';
import { uuidv7 } from '../../adapters/uuid.js';
import type { Caller } from '../../middleware/guards.js';
import { fromDateColumn, fyLabel, istDay, openDay, toDateColumn } from '../../shared/clock.js';
import {
  actorOf,
  atVersion,
  conflict,
  found,
  inStatus,
  omit,
  pageOf,
  plain,
  samePerson,
  takeNumbers,
} from '../../shared/helpers.js';
import type { DocumentInput } from '../documents/index.js';
import { type Entry, type EntryLine, SHOWN_LINES } from '../ledger/index.js';
import type { VoucherQuery, VoucherRow } from './vouchers.repository.js';

type LineInput = Partial<EntryLine> & { accountId: string };
export interface VoucherInput {
  kind: 'MANUAL' | 'OPENING';
  /** MANUAL only; opening balances always carry the books start date. */
  entryDate?: string;
  narration: string;
  lines: LineInput[];
  /** OPENING only: every account comes from the test books, but those in `lines`. */
  fromBooks?: boolean;
}
export interface Decide {
  expectedVersion: number;
  note?: string | null;
}
export interface ReverseInput {
  entryDate?: string;
  reason: string;
}

interface Kind {
  /** Number series of the voucher itself. */
  no: string;
  source: Entry['sourceType'];
  /** We issue this document: it gets its GST number and its date when it is approved. */
  series?: string;
  /** A mistake is taken back by a second voucher (our own invoices: by a credit note). */
  reversible?: boolean;
}
const KIND = {
  MANUAL: { no: 'MJ', source: 'MANUAL', reversible: true },
  OPENING: { no: 'OB', source: 'OPENING' },
  EXPENSE_BILL: { no: 'EB', source: 'BILL', reversible: true },
  PROVIDER_BILL: { no: 'PB', source: 'BILL', reversible: true },
  INVOICE: { no: 'SD', source: 'SALE', series: 'OS' },
  CREDIT_NOTE: { no: 'CD', source: 'CREDIT_NOTE', series: 'OC' },
  RECEIPT: { no: 'RV', source: 'RECEIPT', reversible: true },
} satisfies Record<string, Kind>;
export type VoucherKind = keyof typeof KIND;
export const VOUCHER_KINDS = Object.keys(KIND) as VoucherKind[];
const kindOf = (v: Pick<VoucherRow, 'kind'>): Kind => KIND[v.kind as VoucherKind];

/** What another feature hands in for approval. Number, id and status of its document are set here. */
export interface Draft {
  kind: VoucherKind;
  entryDate: string;
  narration: string;
  lines: EntryLine[];
  /** Only a provider bill can have no lines (its fees are booked already): then its own total. */
  totalPaise?: number;
  partyId?: string;
  reference?: string | null;
  doc?: Omit<DocumentInput, 'refId' | 'docNo' | 'status' | 'postKey'>;
  files?: StoredFile[];
}

const linesOf = (v: Pick<VoucherRow, 'lines'>) => v.lines as unknown as EntryLine[];
const docOf = (v: Pick<VoucherRow, 'doc'>) => v.doc as unknown as DocumentInput | null;
const filesOf = (v: Pick<VoucherRow, 'files'>) => v.files as unknown as StoredFile[];
const full = (l: LineInput): EntryLine => ({
  accountId: l.accountId,
  debitPaise: l.debitPaise ?? 0,
  creditPaise: l.creditPaise ?? 0,
  partyId: l.partyId ?? null,
  gstin: l.gstin ?? null,
  warehouseId: l.warehouseId ?? null,
  note: l.note ?? null,
});

/**
 * Entries people make: manual journals, opening balances, bills, invoices for other sales, money
 * received. PENDING_APPROVAL → APPROVED (posted in the same transaction) | REJECTED | CANCELLED. The
 * approver is never the maker, Super Admin included (exception to D-82).
 */
export class VouchersService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'vouchersRepository'
      | 'ledgerRepository'
      | 'ledgerService'
      | 'documentsRepository'
      | 'documentsService'
      | 'mediaFiles'
      | 'openingService'
      | 'booksService'
      | 'syncService'
      | 'runInTransaction'
      | 'auditRepository'
    >,
  ) {}

  private get repo() {
    return this.deps.vouchersRepository;
  }

  async list(q: VoucherQuery) {
    const page = pageOf(await this.repo.list(q), q.limit);
    const names = await this.partyNames(page.items.map((v) => v.partyId));
    return {
      ...page,
      items: page.items.map((v) => ({
        ...v,
        entryDate: fromDateColumn(v.entryDate),
        partyName: names.get(v.partyId ?? '') ?? null,
      })),
    };
  }

  private async partyNames(ids: readonly (string | null)[]): Promise<Map<string, string>> {
    const known = ids.filter((id): id is string => id !== null);
    if (known.length === 0) return new Map();
    const parties = await this.deps.ledgerRepository.parties(undefined, known);
    return new Map(parties.map((p) => [p.id, p.name]));
  }

  async get(id: string) {
    const v = found(await this.repo.get(id), 'Voucher');
    const all = linesOf(v);
    // Opening balances can have thousands of lines: the sums per account say it all.
    const lines = all.slice(0, SHOWN_LINES);
    const doc = docOf(v);
    const [accounts, party, journal, reversedBy, original, history, booked] = await Promise.all([
      this.deps.ledgerRepository.accounts(undefined, [...new Set(all.map((l) => l.accountId))]),
      this.partyNames([v.partyId, ...lines.map((l) => l.partyId)]),
      v.status === 'APPROVED' ? this.deps.ledgerRepository.journalOf(`voucher:${id}`) : null,
      this.repo.reversalOf(id),
      v.reversesId === null ? null : this.repo.get(v.reversesId),
      this.deps.auditRepository.history(id),
      doc === null ? null : this.deps.documentsRepository.one(undefined, doc.type, doc.refId),
    ]);
    const account = new Map(accounts.map((a) => [a.id, a]));
    const sums = (accountId: string) => {
      const own = all.filter((l) => l.accountId === accountId);
      return {
        debitPaise: own.reduce((n, l) => n + l.debitPaise, 0),
        creditPaise: own.reduce((n, l) => n + l.creditPaise, 0),
        lines: own.length,
      };
    };
    return {
      ...plain(omit(v, 'doc', 'files')),
      entryDate: fromDateColumn(v.entryDate),
      partyName: party.get(v.partyId ?? '') ?? null,
      lines: lines.map((l) => ({
        ...l,
        accountCode: account.get(l.accountId)?.code ?? null,
        accountName: account.get(l.accountId)?.name ?? null,
        partyName: l.partyId === null ? null : (party.get(l.partyId) ?? null),
      })),
      lineCount: all.length,
      accounts: accounts
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((a) => ({ accountId: a.id, code: a.code, name: a.name, ...sums(a.id) })),
      document:
        doc === null
          ? null
          : {
              type: doc.type,
              docNo: doc.docNo,
              docDate: doc.docDate,
              dueOn: doc.dueOn ?? null,
              gstin: doc.gstin ?? null,
              placeOfSupply: doc.placeOfSupply ?? null,
              taxablePaise: doc.taxablePaise ?? 0,
              cgstPaise: doc.cgstPaise ?? 0,
              sgstPaise: doc.sgstPaise ?? 0,
              igstPaise: doc.igstPaise ?? 0,
              totalPaise: doc.totalPaise,
              tdsPaise: Number(doc.meta?.tdsPaise ?? 0),
              duePaise: doc.duePaise ?? 0,
              openPaise: booked === null ? null : Number(booked.duePaise - booked.paidPaise),
              lines: doc.lines ?? [],
            },
      files: filesOf(v).map(({ mime, size, fileName }, n) => ({ n, mime, size, fileName })),
      journalId: journal?.id ?? null,
      journalNo: journal?.journalNo ?? null,
      reversesNo: original?.voucherNo ?? null,
      reversedBy,
      history,
    };
  }

  /** One scan of a voucher; each opening is audited. */
  async file(c: Caller, id: string, n: number): Promise<FileContent> {
    const v = found(await this.repo.get(id), 'Voucher');
    const content = await this.deps.mediaFiles.read(found(filesOf(v)[n] ?? null, 'File'));
    await this.deps.runInTransaction((tx) =>
      this.audit(tx, c, 'voucher.file_opened', id, { fileName: content.fileName }, null),
    );
    return content;
  }

  async create(c: Caller, input: VoucherInput) {
    const { kind, narration } = input;
    const lines = input.lines.map(full);
    return this.save(c, async (tx) => {
      if (kind === 'OPENING')
        return {
          kind,
          narration,
          ...(await this.deps.openingService.lines(tx, lines, input.fromBooks === true)),
        };
      const entryDate = input.entryDate ?? istDay();
      if (entryDate > istDay())
        throw new ValidationError([
          { path: 'entryDate', message: 'The date cannot be in the future' },
        ]);
      return { kind, entryDate, narration, lines };
    });
  }

  /** The day an entry can carry: its own, or the first open one. */
  async openDay(tx: Tx, day: string): Promise<string> {
    const { startsOn } = await this.deps.ledgerRepository.gate(tx);
    return openDay(day, await this.deps.ledgerRepository.lockedThrough(tx), startsOn);
  }

  /** A new voucher with every debit and credit swapped; it needs its own approval. */
  async reverse(c: Caller, id: string, input: ReverseInput) {
    const v = inStatus(found(await this.repo.get(id), 'Voucher'), ['APPROVED']);
    if (kindOf(v).reversible !== true || v.reversesId !== null)
      throw conflict(
        'NOT_REVERSIBLE',
        kindOf(v).series === undefined
          ? 'This entry cannot be reversed: make a new manual journal'
          : 'An issued document is never reversed: use a credit note, or a new invoice',
      );
    const doc = docOf(v);
    if (doc !== null) {
      const now = await this.deps.documentsRepository.one(undefined, doc.type, doc.refId);
      if (now !== null && now.paidPaise !== 0n) throw this.inPayment(doc.docNo);
    }
    const entryDate = input.entryDate ?? istDay();
    if (entryDate < fromDateColumn(v.entryDate) || entryDate > istDay())
      throw new ValidationError([
        { path: 'entryDate', message: 'Choose a day from the original entry up to today' },
      ]);
    return this.save(
      c,
      () =>
        Promise.resolve({
          kind: v.kind as VoucherKind,
          entryDate,
          narration: `Reversal of ${v.voucherNo}: ${input.reason}`.slice(0, 500),
          lines: linesOf(v).map((l) => ({
            ...l,
            debitPaise: l.creditPaise,
            creditPaise: l.debitPaise,
          })),
          totalPaise: Number(v.totalPaise),
        }),
      v,
    );
  }

  async approve(c: Caller, id: string, input: Decide) {
    const kind = await this.deps.runInTransaction(async (tx) => {
      const v = await this.pending(tx, id, input.expectedVersion);
      if (v.makerId === c.userId) throw samePerson('Someone other than the maker must approve');
      // An account may have gone out of use since; a reversal still has to go back to it.
      if (v.reversesId === null && linesOf(v).length > 0)
        await this.deps.ledgerService.check(tx, linesOf(v), { active: true });
      const { series } = kindOf(v);
      const doc = docOf(v);
      const issued = series === undefined || doc === null ? null : await this.issued(tx, series);
      const row = await this.repo.update(tx, id, {
        status: 'APPROVED',
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
        // An invoice of ours is found by its number; a credit note by the invoice it lowers.
        ...(issued === null
          ? {}
          : { doc: { ...doc, ...issued } as object, reference: v.reference ?? issued.docNo }),
      });
      // The books begin anew with opening balances: a rebuild posts them and what came after them.
      const [journal] = await (v.kind === 'OPENING'
        ? this.deps.booksService.openIn(tx, c, row)
        : this.deps.ledgerService.post(tx, this.entriesOf(row)));
      await this.register(tx, row);
      await this.audit(tx, c, 'voucher.approve', id, { journalNo: journal?.journalNo }, input.note);
      return v.kind;
    });
    if (kind === 'OPENING') await this.deps.syncService.readAgain();
    return this.get(id);
  }

  async reject(c: Caller, id: string, input: Decide) {
    await this.deps.runInTransaction(async (tx) => {
      const v = await this.pending(tx, id, input.expectedVersion);
      if (v.makerId === c.userId) throw samePerson('This is your own entry: cancel it instead');
      await this.repo.update(tx, id, {
        status: 'REJECTED',
        decidedBy: c.userId,
        decidedAt: new Date(),
        decisionNote: input.note ?? null,
      });
      await this.audit(tx, c, 'voucher.reject', id, null, input.note);
    });
    return this.get(id);
  }

  /** The maker takes back an entry nobody has decided yet. */
  async cancel(c: Caller, id: string, input: Decide) {
    await this.deps.runInTransaction(async (tx) => {
      const v = await this.pending(tx, id, input.expectedVersion);
      if (v.makerId !== c.userId)
        throw conflict(
          'NOT_MAKER',
          'Only the person who made this entry can cancel it; an approver can reject it',
        );
      await this.repo.update(tx, id, { status: 'CANCELLED', decisionNote: input.note ?? null });
      await this.audit(tx, c, 'voucher.cancel', id, null, input.note);
    });
    return this.get(id);
  }

  /** What a rebuild of the test books posts again. The registers keep what was approved. */
  async approvedEntries(tx: Tx): Promise<Entry[]> {
    const { startsOn } = await this.deps.ledgerRepository.gate(tx);
    return (await this.repo.approved(tx))
      .flatMap((v) => this.entriesOf(v))
      .filter((e) => startsOn === null || e.entryDate >= startsOn);
  }

  private entriesOf(v: VoucherRow): Entry[] {
    const lines = linesOf(v);
    const doc = kindOf(v).series === undefined ? null : docOf(v);
    if (lines.length === 0) return [];
    return [
      {
        sourceType: kindOf(v).source,
        sourceKey: `voucher:${v.id}`,
        sourceNo: doc?.docNo ?? v.voucherNo,
        entryDate: doc?.docDate ?? fromDateColumn(v.entryDate),
        narration: v.narration,
        postedBy: v.makerId,
        lines,
      },
    ];
  }

  /** Number and date of a document we issue: numbers have no gaps, so not before it is approved. */
  private async issued(tx: Tx, series: string): Promise<Pick<DocumentInput, 'docNo' | 'docDate'>> {
    const docDate = istDay();
    const fy = fyLabel(docDate);
    const no = await takeNumbers(tx, series, fy);
    return { docNo: `${series}-${fy}-${String(no).padStart(5, '0')}`, docDate };
  }

  /** A bill or invoice enters its register and closes what it settles; a reversal undoes both. */
  private async register(tx: Tx, v: VoucherRow): Promise<void> {
    const doc = docOf(v);
    if (doc === null) return;
    const { documentsRepository, documentsService } = this.deps;
    const undo = v.reversesId !== null;
    await documentsService.settle(tx, doc.meta?.settles ?? [], undo ? -1 : 1);
    if (undo) {
      if (!(await documentsRepository.reverse(tx, doc.type, doc.refId, `voucher:${v.id}`)))
        throw this.inPayment(doc.docNo);
      return;
    }
    const row = await documentsRepository.put(tx, doc);
    if (v.kind === 'CREDIT_NOTE') await documentsService.setOff(tx, row);
  }

  private inPayment(docNo: string) {
    return conflict(
      'ALREADY_PAID',
      `A payment uses ${docNo}: cancel the payment, or report it as returned, first`,
    );
  }

  /** Checks an entry, numbers it and lays it before a second person. `reverses` = the one it takes back. */
  async save(c: Caller, build: (tx: Tx) => Promise<Draft>, reverses?: VoucherRow) {
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        // Holds the settings: the start of the books cannot change while this is made.
        const { startsOn } = await this.deps.ledgerRepository.gate(tx);
        const v = await build(tx);
        const total =
          v.lines.length === 0
            ? (v.totalPaise ?? 0)
            : await this.deps.ledgerService.check(tx, v.lines, { active: reverses === undefined });
        this.deps.ledgerService.assertOpen(
          v.entryDate,
          await this.deps.ledgerRepository.lockedThrough(tx),
          startsOn,
        );
        const fy = fyLabel(istDay());
        const { no, series } = kindOf(v);
        const voucherNo = `${no}-${fy}-${String(await takeNumbers(tx, no, fy)).padStart(4, '0')}`;
        const voucherId = uuidv7();
        const row = await this.repo.create(tx, {
          id: voucherId,
          kind: v.kind,
          voucherNo,
          entryDate: toDateColumn(v.entryDate),
          narration: v.narration,
          lines: v.lines,
          totalPaise: BigInt(total),
          partyId: reverses?.partyId ?? v.partyId ?? null,
          reference: reverses?.reference ?? v.reference ?? null,
          doc:
            reverses !== undefined
              ? docOf(reverses)
              : v.doc === undefined
                ? null
                : {
                    ...v.doc,
                    refId: voucherId,
                    docNo: voucherNo,
                    status: series === undefined ? 'APPROVED' : 'ISSUED',
                    postKey: `voucher:${voucherId}`,
                  },
          files: v.files ?? [],
          reversesId: reverses?.id ?? null,
          makerId: c.userId,
        });
        await this.audit(tx, c, 'voucher.create', row.id, omit(row, 'files'), null);
        return row.id;
      });
      return await this.get(id);
    } catch (err) {
      // Partial unique indexes: acc_vouchers_one_opening · acc_vouchers_one_reversal.
      if (!isUniqueViolation(err)) throw err;
      throw conflict('ALREADY_EXISTS', 'There is already one waiting for approval or approved');
    }
  }

  private async pending(tx: Tx, id: string, expectedVersion: number): Promise<VoucherRow> {
    return inStatus(atVersion(await this.repo.lock(tx, id), expectedVersion, 'Voucher'), [
      'PENDING_APPROVAL',
    ]);
  }

  private audit(
    tx: Tx,
    c: Caller,
    action: string,
    id: string,
    after: object | null,
    reason: string | null | undefined,
  ) {
    return this.deps.auditRepository.record(tx, actorOf(c), {
      action,
      targetType: 'voucher',
      targetId: id,
      after,
      reason: reason ?? null,
    });
  }
}
