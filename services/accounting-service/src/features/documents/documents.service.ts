import { NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Upstream } from '../../adapters/upstreams.js';
import type { Caller } from '../../middleware/guards.js';
import { actorOf, conflict, pageOf, plain } from '../../shared/helpers.js';
import type { DocumentQuery, DocumentRow, DocumentType } from './documents.repository.js';

/** What the PDF route of an owner answers: a short-lived link, or the file itself. */
export type FileLink =
  { url: string; expiresAt: string } | { fileName: string; mime: string; base64: string };

/** Documents whose owner keeps the original file. */
const FILES: Partial<Record<DocumentType, { service: Upstream; path: (id: string) => string }>> = {
  SALES_INVOICE: { service: 'order', path: (id) => `/internal/invoices/accounting/${id}/file` },
  CREDIT_NOTE: { service: 'order', path: (id) => `/internal/invoices/accounting/${id}/file` },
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
      rows.map(({ meta, ...r }) => ({ ...r, irn: (meta as { irn?: string | null }).irn ?? null })),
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
      hasFile: FILES[type] !== undefined,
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

  async file(c: Caller, type: DocumentType, id: string): Promise<FileLink> {
    const d = await this.repo.one(undefined, type, id);
    if (d === null) throw new NotFoundError('Document');
    const owner = FILES[type];
    if (owner === undefined)
      throw conflict('NO_FILE', 'There is no file for this kind of document');
    const link = await this.deps.upstreams.get<FileLink>(owner.service, owner.path(id));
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
}
