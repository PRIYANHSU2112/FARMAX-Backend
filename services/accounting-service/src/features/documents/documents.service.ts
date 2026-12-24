import { NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Upstream } from '../../adapters/upstreams.js';
import type { FileContent } from '../../adapters/media.js';
import type { Caller } from '../../middleware/guards.js';
import { istDay, toDateColumn } from '../../shared/clock.js';
import { actorOf, conflict, omit, pageOf, plain } from '../../shared/helpers.js';
import { renderDocumentPdf } from './documents.pdf.js';
import {
  type DocumentLine,
  type DocumentQuery,
  type DocumentRow,
  type DocumentType,
  OPEN_ACCOUNT,
  type OpenQuery,
  type Settled,
} from './documents.repository.js';

/** What the PDF route of an owner answers: a short-lived link, or the file itself. */
export type FileLink = { url: string; expiresAt: string } | FileContent;

/** Where the original file is: at the service that issued it, in our own scans, or printed here. */
type FileSource = { service: Upstream; path: string } | 'SCAN' | 'PRINT';

const fileSource = (d: DocumentRow): FileSource | null => {
  const order = {
    service: 'order',
    path: `/internal/invoices/accounting/${d.refId}/file`,
  } as const;
  const ads = {
    service: 'ads',
    path: `/internal/ads/accounting/invoices/${d.refId}/file`,
  } as const;
  switch (d.type as DocumentType) {
    case 'SALES_INVOICE':
      return order;
    case 'AD_INVOICE':
      return ads;
    case 'CREDIT_NOTE':
      return d.orderId !== null ? order : d.postKey?.startsWith('addoc:') === true ? ads : 'PRINT';
    case 'SERVICE_INVOICE':
    case 'OTHER_INVOICE':
      return 'PRINT';
    case 'EXPENSE_BILL':
    case 'PROVIDER_BILL':
      return (d.meta as { files?: number }).files ? 'SCAN' : null;
    case 'VENDOR_BILL':
      // Only once the vendor sent its invoice.
      return d.reference === null
        ? null
        : { service: 'vendor', path: `/internal/settlements/accounting/bills/${d.refId}/file` };
    default:
      return null;
  }
};

/** One open item a person chose to settle, and how much of it. */
export interface BillChoice {
  documentId: string;
  amountPaise: number;
}
export interface OpenItem extends Settled {
  type: DocumentType;
  docNo: string;
  reference: string | null;
}

/** Entries of vendor goods → how vendor-service finds the daily bill they are on. */
const BILL_BY: Record<string, string> = {
  vsale: 'sourceId',
  vdue: 'id',
  vrev: 'titleEventId',
  vloss: 'titleEventId',
  vtds: 'titleEventId',
};

/**
 * The registers and the read-only details behind them. They hold no bank account, phone or email, so
 * the CA sees everything there is; a file opens through here and each opening is audited.
 */
export class DocumentsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'documentsRepository'
      | 'ledgerRepository'
      | 'vouchersService'
      | 'config'
      | 'upstreams'
      | 'runInTransaction'
      | 'auditRepository'
    >,
  ) {}

  private get repo() {
    return this.deps.documentsRepository;
  }

  async list(q: DocumentQuery) {
    const rows = await this.repo.list(q);
    return pageOf(
      rows.map(({ meta, ...r }) => ({
        ...r,
        openPaise: r.duePaise - r.paidPaise,
        taxPaise: r.cgstPaise + r.sgstPaise + r.igstPaise,
        irn: (meta as { irn?: string | null }).irn ?? null,
        inBooks: r.journalId !== null,
      })),
      q.limit,
    );
  }

  totals(q: Parameters<Cradle['documentsRepository']['totals']>[0]) {
    return this.repo.totals(q);
  }

  /** One document with its lines, its entry in the books and the documents that belong to it. */
  async get(type: DocumentType, id: string) {
    const d = await this.repo.one(undefined, type, id);
    if (d === null) throw new NotFoundError('Document');
    const [original, corrections, entries] = await Promise.all([
      d.originalRef === null ? null : this.repo.byRef(d.originalRef),
      this.repo.correcting(undefined, d.refId),
      this.repo.entriesOf(d),
    ]);
    const short = (x: DocumentRow) => ({
      type: x.type,
      refId: x.refId,
      docNo: x.docNo,
      docDate: x.docDate,
      status: x.status,
      totalPaise: Number(x.totalPaise),
    });
    return {
      ...plain(d),
      lines: d.lines as unknown as DocumentLine[],
      openPaise: Number(d.duePaise - d.paidPaise),
      hasFile: fileSource(d) !== null,
      original: original === null ? null : short(original),
      corrections: corrections.map(short),
      journals: entries.map((j) => ({
        id: j.id,
        journalNo: j.journalNo,
        entryDate: j.entryDate,
        narration: j.narration,
        lines: j.lines.map((l) => ({
          accountCode: l.account.code,
          accountName: l.account.name,
          partyName: l.party?.name ?? null,
          debitPaise: Number(l.debitPaise),
          creditPaise: Number(l.creditPaise),
          note: l.note,
        })),
      })),
    };
  }

  /** The document behind an entry; a purchase of vendor goods opens the vendor's daily bill. */
  async behind(sourceKey: string) {
    const own = await this.repo.behind(sourceKey);
    const [prefix = '', id = ''] = sourceKey.split(':');
    const by = BILL_BY[prefix];
    if (own !== null || by === undefined) return own;
    // The entry can be read without it: vendor-service down = no link.
    const { billId } = await this.deps.upstreams
      .get<{ billId: string | null }>(
        'vendor',
        `/internal/settlements/accounting/bill-of?${by}=${id}`,
      )
      .catch(() => ({ billId: null }));
    const bill = billId === null ? null : await this.repo.one(undefined, 'VENDOR_BILL', billId);
    return bill === null ? null : { type: bill.type, refId: bill.refId, docNo: bill.docNo };
  }

  async file(c: Caller, type: DocumentType, id: string): Promise<FileLink> {
    const d = await this.repo.one(undefined, type, id);
    if (d === null) throw new NotFoundError('Document');
    const source = fileSource(d);
    if (source === null) throw conflict('NO_FILE', 'There is no file for this kind of document');
    // Opening a scan is audited where the scan is.
    if (source === 'SCAN') return this.deps.vouchersService.file(c, d.refId, 0);
    const link =
      source === 'PRINT'
        ? await this.print(d)
        : await this.deps.upstreams.get<FileLink>(source.service, source.path);
    await this.deps.runInTransaction((tx) =>
      this.deps.auditRepository.record(tx, actorOf(c), {
        action: 'document.file_opened',
        targetType: 'document',
        targetId: id,
        after: { type, docNo: d.docNo },
      }),
    );
    return link;
  }

  private async print(d: DocumentRow): Promise<FileContent> {
    const { config } = this.deps;
    const original = d.originalRef === null ? null : await this.repo.byRef(d.originalRef);
    const seller = {
      legalName: config.SELLER_LEGAL_NAME ?? 'FarmX',
      address: config.SELLER_ADDRESS ?? null,
    };
    const bytes = await renderDocumentPdf(d, seller, original);
    return {
      fileName: `${d.docNo}.pdf`,
      mime: 'application/pdf',
      base64: bytes.toString('base64'),
    };
  }

  // ── open items: bills to pay, debit notes to use, invoices of ours to be paid ──

  async open(q: OpenQuery) {
    const today = toDateColumn(istDay()).getTime();
    return pageOf(
      (await this.repo.open(q)).map((d) => ({
        ...omit(d, 'lines', 'meta', 'postKey'),
        openPaise: d.duePaise - d.paidPaise,
        amountPaise: Math.abs(Number(d.duePaise - d.paidPaise)),
        overdueDays:
          d.dueOn === null
            ? null
            : Math.max(0, Math.round((today - d.dueOn.getTime()) / 86_400_000)),
      })),
      q.limit,
    );
  }

  /** The items a person chose, checked and with their sign: what others owe us is minus. */
  async chosen(tx: Tx, partyId: string, picks: readonly BillChoice[]): Promise<OpenItem[]> {
    const rows = new Map(
      (
        await this.repo.byIds(
          tx,
          picks.map((p) => p.documentId),
        )
      ).map((d) => [d.id, d]),
    );
    const issues: { path: string; message: string }[] = [];
    const items = picks.flatMap((p, i): OpenItem[] => {
      const d = rows.get(p.documentId);
      const type = d?.type as DocumentType;
      if (d?.partyId !== partyId || OPEN_ACCOUNT[type] === undefined) {
        issues.push({ path: `bills.${String(i)}.documentId`, message: 'Not a bill of this party' });
        return [];
      }
      const open = Number(d.duePaise - d.paidPaise);
      if (p.amountPaise > Math.abs(open))
        issues.push({
          path: `bills.${String(i)}.amountPaise`,
          message: `Only ₹${(Math.abs(open) / 100).toLocaleString('en-IN')} of ${d.docNo} is open`,
        });
      const { id: documentId, docNo, reference } = d;
      return [{ documentId, type, docNo, reference, paise: Math.sign(open) * p.amountPaise }];
    });
    if (issues.length > 0) throw new ValidationError(issues);
    return items;
  }

  /** Counts items as paid (−1 = open again). In one order for everybody, so nobody waits in a circle. */
  async settle(tx: Tx, items: readonly Settled[], sign: 1 | -1): Promise<void> {
    for (const { documentId, paise } of [...items].sort((a, b) =>
      a.documentId.localeCompare(b.documentId),
    ))
      if (!(await this.repo.settle(tx, { documentId, paise: sign * paise })))
        throw conflict(
          'NOT_OPEN',
          'Somebody else used one of these bills; reload and choose again',
        );
  }

  /** A credit note first lowers what is still open on its invoice; only the rest is owed back. */
  async setOff(tx: Tx, note: DocumentRow): Promise<void> {
    const invoice =
      note.originalRef === null ? null : await this.repo.one(tx, 'OTHER_INVOICE', note.originalRef);
    if (invoice === null) return;
    const paise = Math.min(
      Number(note.duePaise - note.paidPaise),
      Number(invoice.paidPaise - invoice.duePaise),
    );
    if (paise <= 0) return;
    await this.settle(
      tx,
      [
        { documentId: note.id, paise },
        { documentId: invoice.id, paise: -paise },
      ],
      1,
    );
  }
}
