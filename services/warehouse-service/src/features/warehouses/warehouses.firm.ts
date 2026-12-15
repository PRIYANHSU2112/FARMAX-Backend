import { ConflictError, ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { BankAccountWrite, BankAccountRow } from './warehouses.repository.js';
import type {
  BankAccountFull,
  BankAccountInput,
  BankAccountMasked,
  WarehouseDocType,
  WarehouseDocumentInput,
  WarehouseDocumentView,
} from './warehouses.types.js';

export interface VerifiedDoc {
  docType: WarehouseDocType;
  mediaKey: string;
  mime: string;
  sizeBytes: number;
  fileName: string | null;
}

const masked = (b: BankAccountRow): BankAccountMasked => ({
  holderName: b.holderName,
  ifsc: b.ifsc,
  last4: b.last4,
  proofUploaded: b.proofKey !== null,
  version: b.version,
  updatedAt: b.updatedAt.toISOString(),
});

/**
 * D-78 C52 firm documents + D11 bank account of a warehouse. The account number is AES-256-GCM
 * encrypted (D-77 payee pattern); lists and details show holder, IFSC and last 4 only. Callers
 * (WarehousesService) check access first; every write runs inside the caller's transaction.
 */
export class WarehouseFirm {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'warehousesRepository' | 'mediaClient' | 'bankCipher' | 'auditService'
    >,
  ) {}

  /** Receipts are checked before the transaction (local HMAC, no network). */
  verifyDocs(caller: Caller, docs: readonly WarehouseDocumentInput[] | undefined): VerifiedDoc[] {
    const seen = new Set<string>();
    return (docs ?? []).map((d, i) => {
      if (seen.has(d.docType))
        throw new ValidationError([
          { path: `body.documents[${String(i)}].docType`, message: 'is listed twice' },
        ]);
      seen.add(d.docType);
      const f = this.deps.mediaClient.verify(
        d.receipt,
        caller.userId,
        `body.documents[${String(i)}].receipt`,
        'wms_document',
      );
      return { docType: d.docType, mediaKey: f.key, mime: f.mime, sizeBytes: f.size, fileName: f.fileName ?? null };
    });
  }

  async saveDocs(tx: Tx, caller: Caller, warehouseId: string, docs: readonly VerifiedDoc[]): Promise<void> {
    if (docs.length === 0) return;
    for (const d of docs) await this.deps.warehousesRepository.upsertDoc(tx, warehouseId, d, caller.userId);
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action: 'warehouse.documents_set',
        targetType: 'warehouse',
        targetId: warehouseId,
        after: { docTypes: docs.map((d) => d.docType) },
      },
    );
  }

  /** Encrypts before the transaction; 503 when WAREHOUSE_BANK_KEYS is not configured. */
  sealBank(caller: Caller, input: BankAccountInput, field: string): BankAccountWrite {
    const cipher = this.deps.bankCipher;
    if (cipher === null) throw new ServiceUnavailableError('Bank account storage is not configured');
    const proof =
      input.proofReceipt == null
        ? null
        : this.deps.mediaClient.verify(input.proofReceipt, caller.userId, `${field}.proofReceipt`, 'wms_document');
    const sealed = cipher.encrypt(input.accountNumber);
    return {
      holderName: input.holderName,
      ifsc: input.ifsc,
      last4: input.accountNumber.slice(-4),
      accountCipher: sealed.cipher,
      accountKid: sealed.kid,
      proofKey: proof?.key ?? null,
      proofMime: proof?.mime ?? null,
      updatedBy: caller.userId,
    };
  }

  /**
   * Insert (expectedVersion 0) or versioned replace. A missing proof keeps the stored one.
   * Audit holds the masked values only.
   */
  async saveBank(
    tx: Tx,
    caller: Caller,
    warehouseId: string,
    data: BankAccountWrite,
    expectedVersion: number,
    reason: string | null,
  ): Promise<void> {
    const repo = this.deps.warehousesRepository;
    const before = await repo.bankAccount(warehouseId, tx);
    const current = before?.version ?? 0;
    if (current !== expectedVersion)
      throw new ConflictError('The bank account was changed by someone else; reload and retry', {
        details: { reason: 'VERSION_CONFLICT', currentVersion: current },
      });
    const write =
      data.proofKey === null && before !== null
        ? { ...data, proofKey: before.proofKey, proofMime: before.proofMime }
        : data;
    const saved =
      before === null
        ? await repo.insertBankAccount(tx, warehouseId, write)
        : await repo.updateBankAccount(tx, warehouseId, expectedVersion, write);
    if (!saved)
      throw new ConflictError('The bank account was changed by someone else; reload and retry', {
        details: { reason: 'VERSION_CONFLICT' },
      });
    await this.deps.auditService.record(
      tx,
      { userId: caller.userId, ip: caller.ip, requestId: caller.requestId },
      {
        action: 'warehouse.bank_account_set',
        targetType: 'warehouse',
        targetId: warehouseId,
        before: before === null ? null : { holderName: before.holderName, ifsc: before.ifsc, last4: before.last4 },
        after: { holderName: write.holderName, ifsc: write.ifsc, last4: write.last4 },
        reason,
      },
    );
  }

  /** Documents (signed URLs) + masked bank account for the warehouse detail. */
  async views(warehouseId: string): Promise<{
    documents: WarehouseDocumentView[];
    bankAccount: BankAccountMasked | null;
  }> {
    const repo = this.deps.warehousesRepository;
    const [docs, bank] = await Promise.all([repo.documents(warehouseId), repo.bankAccount(warehouseId)]);
    const urls = await this.deps.mediaClient.signRead(docs.map((d) => d.mediaKey));
    return {
      documents: docs.map((d) => ({
        docType: d.docType as WarehouseDocType,
        mime: d.mime,
        sizeBytes: d.sizeBytes,
        fileName: d.fileName,
        uploadedAt: d.uploadedAt.toISOString(),
        url: urls[d.mediaKey] ?? null,
      })),
      bankAccount: bank === null ? null : masked(bank),
    };
  }

  /** Full account number; the caller audits the read in its transaction. */
  async full(warehouseId: string): Promise<BankAccountFull | null> {
    const bank = await this.deps.warehousesRepository.bankAccount(warehouseId);
    if (bank === null) return null;
    const cipher = this.deps.bankCipher;
    if (cipher === null) throw new ServiceUnavailableError('Bank account storage is not configured');
    const urls = await this.deps.mediaClient.signRead(bank.proofKey === null ? [] : [bank.proofKey]);
    return {
      ...masked(bank),
      accountNumber: cipher.decrypt(bank.accountCipher, bank.accountKid),
      proofUrl: bank.proofKey === null ? null : (urls[bank.proofKey] ?? null),
    };
  }
}
