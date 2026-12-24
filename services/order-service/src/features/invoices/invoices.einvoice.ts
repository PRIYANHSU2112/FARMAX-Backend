import { createHash } from 'node:crypto';

import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Actor } from '../audit/index.js';
import type { EInvoiceRow } from './invoices.repository.js';

type Status = EInvoiceRow['status'];
const conflict = (reason: string, message: string) => new ConflictError(message, { details: { reason } });
/** A PENDING submit older than this is treated as lost (crash between the two steps) and may be retried. */
const STALE_MS = 5 * 60_000;
/** IRP rule: an IRN can be cancelled within 24 hours of generation. */
const CANCEL_WINDOW_MS = 24 * 3_600_000;

export interface EnteredIrn {
  irn: string;
  ackNo: string;
  ackDate: Date;
  signedQr: string;
}

/**
 * Deterministic stand-in for the IRP (dev / tests only; refused in prod by config). The IRN is the
 * NIC formula (SHA-256 of GSTIN + FY + document type + number); the QR payload is marked MOCK.
 */
const mockIrp = (d: { sellerGstin: string; fy: string; docType: string; docNo: string }, total: bigint): EnteredIrn => {
  const irn = createHash('sha256').update(`${d.sellerGstin}${d.fy}${d.docType === 'CREDIT_NOTE' ? 'CRN' : 'INV'}${d.docNo}`).digest('hex');
  return {
    irn,
    ackNo: BigInt(`0x${irn.slice(0, 13)}`).toString().slice(0, 15).padStart(15, '1'),
    ackDate: new Date(),
    signedQr: Buffer.from(JSON.stringify({ mock: true, irn, docNo: d.docNo, total: total.toString() })).toString('base64url'),
  };
};

/** What the signed QR (a JWT whose `data` is JSON text) says; null when it is not readable. */
const readQr = (text: string): Partial<Record<'SellerGstin' | 'DocNo' | 'Irn', string>> | null => {
  try {
    const payload = JSON.parse(Buffer.from(text.split('.')[1] ?? '', 'base64url').toString()) as { data: string };
    return JSON.parse(payload.data) as Partial<Record<'SellerGstin' | 'DocNo' | 'Irn', string>>;
  } catch {
    return null;
  }
};

const view = (e: EInvoiceRow) => ({
  id: e.taxDocumentId,
  docNo: e.docNo,
  docType: e.docType,
  orderId: e.orderId,
  buyerGstin: e.buyerGstin,
  total: Number(e.totalPaise) / 100,
  issuedAt: e.issuedAt,
  status: e.status,
  attempts: e.attempts,
  lastError: e.lastError,
  generatedAt: e.generatedAt,
  cancelledAt: e.cancelledAt,
  cancelReason: e.cancelReason,
  version: e.version,
});

/**
 * D-77 W20.02 e-invoices: the IRN workflow of B2B tax documents (row created with the document).
 * Submit / retry run in two steps so no provider call happens inside a transaction: lock → PENDING
 * (attempt n) → call → GENERATED / FAILED guarded on attempt n (a late answer of an older attempt
 * changes nothing). With EINVOICE_PROVIDER=off nothing is sent: 409 PROVIDER_OFF, connector
 * NOT_AVAILABLE (real IRP / GSP client: Future).
 */
export class EInvoices {
  constructor(private readonly deps: Pick<Cradle, 'invoicesRepository' | 'auditService' | 'runInTransaction' | 'config' | 'logger'>) {}

  private get repo() {
    return this.deps.invoicesRepository;
  }

  private get connector() {
    return this.deps.config.EINVOICE_PROVIDER === 'off' ? 'NOT_AVAILABLE' : 'MOCK';
  }

  async list(q: { status?: Status; q?: string; cursor?: string; limit: number }) {
    const page = await this.repo.einvoices(q);
    return { ...page, items: page.items.map(view) };
  }

  async get(id: string) {
    const [e, irn] = await Promise.all([this.repo.einvoice(id), this.repo.irnOf(id)]);
    if (e === null || irn === null) throw new NotFoundError('E-invoice');
    return {
      ...view(e),
      irn: irn.irn,
      ackNo: irn.ackNo,
      ackDate: irn.ackDate,
      signedQr: irn.signedQr,
      applicability: 'B2B (buyer GSTIN present)',
      connector: this.connector,
    };
  }

  async kpis() {
    const n = await this.repo.einvoiceCounts();
    const c = (s: Status) => n[s] ?? 0;
    return {
      toSubmit: c('DRAFT'),
      pending: c('PENDING'),
      failed: c('FAILED'),
      generated: c('GENERATED'),
      cancelled: c('CANCELLED'),
      connector: this.connector,
    };
  }

  /** DRAFT → IRN. Retry: FAILED, or a PENDING submit that never finished. */
  async submit(actor: Actor, id: string, expectedVersion: number, retry = false) {
    if (this.deps.config.EINVOICE_PROVIDER === 'off')
      throw conflict('PROVIDER_OFF', 'E-invoicing is not connected (no IRP / GSP provider configured)');
    const claimed = await this.deps.runInTransaction(async (tx) => {
      const e = await this.locked(tx, id, expectedVersion);
      const stale = e.status === 'PENDING' && e.updatedAt.getTime() < Date.now() - STALE_MS;
      const ok = retry ? e.status === 'FAILED' || stale : e.status === 'DRAFT';
      if (!ok) throw conflict('INVALID_STATE', `The e-invoice is ${e.status}`);
      const attempts = e.attempts + 1;
      await this.repo.moveEInvoice(tx, id, { status: e.status }, { status: 'PENDING', attempts, submittedBy: actor.userId, lastError: null });
      await this.audit(tx, actor, retry ? 'einvoice.retried' : 'einvoice.submitted', id, e.status, 'PENDING');
      return { attempts, total: e.totalPaise };
    });
    const doc = await this.repo.irnOf(id);
    if (doc === null) throw new NotFoundError('E-invoice');
    let irn: EnteredIrn;
    try {
      irn = mockIrp(doc, claimed.total);
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 500) : 'provider error';
      await this.repo.moveEInvoice(undefined, id, { status: 'PENDING', attempts: claimed.attempts }, { status: 'FAILED', lastError: message });
      throw conflict('PROVIDER_FAILED', message);
    }
    await this.deps.runInTransaction(async (tx) => {
      const moved = await this.repo.moveEInvoice(
        tx,
        id,
        { status: 'PENDING', attempts: claimed.attempts },
        { status: 'GENERATED', generatedAt: irn.ackDate },
      );
      if (moved === 0) return; // a newer attempt owns the row
      await this.repo.setIrn(tx, id, irn);
      await this.audit(tx, actor, 'einvoice.generated', id, 'PENDING', 'GENERATED');
    });
    return this.get(id);
  }

  /** D-84: staff uploaded the document on the portal themselves and type in the answer. */
  async enter(actor: Actor, id: string, expectedVersion: number, irn: EnteredIrn) {
    const doc = await this.repo.irnOf(id);
    if (doc === null) throw new NotFoundError('E-invoice');
    const issue = (path: string, message: string) => new ValidationError([{ path, message }]);
    const qr = readQr(irn.signedQr);
    if (qr === null) throw issue('signedQr', 'This is not the text of a signed QR code');
    if (qr.DocNo !== doc.docNo || qr.SellerGstin !== doc.sellerGstin || qr.Irn?.toLowerCase() !== irn.irn)
      throw conflict('QR_MISMATCH', `The QR code is of ${qr.DocNo ?? 'another document'}, not of ${doc.docNo} with this IRN`);
    if (irn.ackDate.getTime() > Date.now() + 5 * 60_000) throw issue('ackDate', 'The date is in the future');
    await this.deps.runInTransaction(async (tx) => {
      const e = await this.locked(tx, id, expectedVersion);
      const lost = e.status === 'PENDING' && e.updatedAt.getTime() < Date.now() - STALE_MS;
      if (e.status !== 'DRAFT' && e.status !== 'FAILED' && !lost)
        throw conflict('INVALID_STATE', `The e-invoice is ${e.status}`);
      // The portal gives a time without our seconds: a day of slack.
      if (irn.ackDate.getTime() < e.issuedAt.getTime() - 24 * 3_600_000)
        throw issue('ackDate', 'The date is before the invoice');
      await this.repo.moveEInvoice(tx, id, { status: e.status }, {
        status: 'GENERATED',
        attempts: e.attempts + 1,
        submittedBy: actor.userId,
        generatedAt: irn.ackDate,
        lastError: null,
      });
      await this.repo.setIrn(tx, id, irn);
      await this.audit(tx, actor, 'einvoice.entered', id, e.status, 'GENERATED');
    });
    return this.get(id);
  }

  /** The IRN of a shipment's active invoice (warehouse documents page); null = no invoice. */
  async ofShipment(orderId: string, shipmentId: string) {
    const id = await this.repo.activeInvoiceId(orderId, shipmentId);
    const doc = id === null ? null : await this.repo.irnOf(id);
    return doc === null
      ? null
      : {
          docNo: doc.docNo,
          buyerGstin: doc.buyerGstin,
          irn: doc.irn,
          ackNo: doc.ackNo,
          ackDate: doc.ackDate,
        };
  }

  /** The warehouse types in the IRN of a shipment's active invoice. The same IRN again changes nothing. */
  async enterForShipment(actor: Actor, orderId: string, shipmentId: string, irn: EnteredIrn) {
    const id = await this.repo.activeInvoiceId(orderId, shipmentId);
    const e = id === null ? null : await this.repo.einvoice(id);
    if (id === null || e === null)
      throw new NotFoundError('E-invoice', { details: { reason: id === null ? 'NO_INVOICE' : 'NOT_B2B' } });
    if ((await this.repo.irnOf(id))?.irn !== irn.irn) await this.enter(actor, id, e.version, irn);
    return this.ofShipment(orderId, shipmentId);
  }

  /** IRN cancel: within 24 h of generation, with a reason. The tax document itself stays. */
  async cancel(actor: Actor, id: string, input: { expectedVersion: number; reason: string }) {
    if (this.deps.config.EINVOICE_PROVIDER === 'off')
      throw conflict('PROVIDER_OFF', 'E-invoicing is not connected (no IRP / GSP provider configured)');
    await this.deps.runInTransaction(async (tx) => {
      const e = await this.locked(tx, id, input.expectedVersion);
      if (e.status !== 'GENERATED') throw conflict('INVALID_STATE', `The e-invoice is ${e.status}`);
      if (e.generatedAt === null || e.generatedAt.getTime() < Date.now() - CANCEL_WINDOW_MS)
        throw conflict('CANCEL_WINDOW_PASSED', 'An IRN can be cancelled only within 24 hours; issue a credit note instead');
      await this.repo.moveEInvoice(tx, id, { status: 'GENERATED' }, {
        status: 'CANCELLED',
        cancelledBy: actor.userId,
        cancelledAt: new Date(),
        cancelReason: input.reason,
      });
      await this.audit(tx, actor, 'einvoice.cancelled', id, 'GENERATED', 'CANCELLED', input.reason);
    });
    return this.get(id);
  }

  private async locked(tx: Tx, id: string, expectedVersion: number) {
    const e = await this.repo.lockEInvoice(tx, id);
    if (e === null) throw new NotFoundError('E-invoice');
    if (e.version !== expectedVersion) throw conflict('VERSION_CONFLICT', 'The e-invoice changed; reload it');
    return e;
  }

  private audit(tx: Tx, actor: Actor, action: string, id: string, from: Status, to: Status, reason: string | null = null) {
    return this.deps.auditService.record(tx, actor, {
      action,
      targetType: 'einvoice',
      targetId: id,
      before: { status: from },
      after: { status: to },
      reason,
    });
  }
}
