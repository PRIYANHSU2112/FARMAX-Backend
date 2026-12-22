import { isSuperAdmin } from '@farmx/common/auth';
import {
  AppError,
  ErrorCode,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { type RunInTransaction, type Tx, isUniqueViolation } from '@farmx/database';
import type { LogisticsDocumentChangeV1 } from '@farmx/infra/events';

import { emitLogisticsEvent } from '../../adapters/events.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { PiiCrypto } from '../../adapters/pii-crypto.js';
import type { WarehouseClient } from '../../adapters/warehouse-client.js';
import { type Caller, type Driver, actorOf, driverActorOf } from '../../middleware/guards.js';
import { conflict, indiaToday, toDate, versionConflict, ymd } from '../../middleware/http.js';
import { listWhere, requireAt } from '../../middleware/scope.js';
import { type Actor, type AuditService, SYSTEM } from '../audit/index.js';
import type { DriversService, Subject, SubjectType } from '../drivers/index.js';
import {
  DRIVER_DOC_TYPES,
  type DocType,
  type SettingsService,
  VEHICLE_DOC_TYPES,
} from '../settings/index.js';
import type { DocumentRow, DocumentsRepository, OwnerType } from './documents.repository.js';
import { DOC_RULES, computeEligibility, maskNumber, normaliseNumber } from './documents.rules.js';

interface Deps {
  documentsRepository: DocumentsRepository;
  driversService: DriversService;
  settingsService: SettingsService;
  auditService: AuditService;
  runInTransaction: RunInTransaction;
  mediaClient: MediaClient;
  warehouseClient: WarehouseClient;
  piiCrypto: PiiCrypto;
  logger: Logger;
}

export interface SubmitInput {
  docType: DocType;
  number?: string;
  aadhaarLast4?: string;
  validUntil?: string;
  receipt: string;
}

interface Submitter {
  userId: string;
  type: 'DRIVER' | 'STAFF';
  actor: Actor;
  correlationId: string;
}

const DAY_MS = 86_400_000;
const PAGE = 100;

const refuse = (reason: string, message: string, extra: Record<string, unknown> = {}) =>
  new AppError(ErrorCode.VALIDATION_ERROR, message, 422, { details: { reason, ...extra } });

/** Document as the driver / panel list sees it (never the number, only the mask). */
const view = (d: DocumentRow) => ({
  id: d.id,
  ownerType: d.ownerType,
  ownerId: d.ownerId,
  warehouseId: d.warehouseId,
  docType: d.docType,
  status: d.status,
  numberMasked: d.numberMasked,
  validUntil: ymd(d.validUntil),
  fileName: d.fileName,
  contentType: d.contentType,
  size: d.size,
  rejectReason: d.rejectReason,
  submittedByType: d.submittedByType,
  submittedAt: d.createdAt.toISOString(),
  reviewedAt: d.reviewedAt?.toISOString() ?? null,
  version: d.version,
});

/** Audit copy: masked number and dates only. */
const auditCopy = (d: DocumentRow) => ({
  docType: d.docType,
  status: d.status,
  numberMasked: d.numberMasked,
  validUntil: ymd(d.validUntil),
});

/**
 * Driver and vehicle compliance documents (D-67 §3.12): driver-app and staff submissions,
 * four-eyes review, expiry with 30 / 7 / 1-day notices, and the eligibility that gates trips.
 * Numbers are AES-256-GCM encrypted + keyed HMAC + masked; Aadhaar is the last 4 digits only.
 */
export class DocumentsService {
  constructor(private readonly deps: Deps) {}

  // ── submit ──

  /** Driver app: own documents, or those of the driver's default vehicle. */
  async submitByDriver(d: Driver, input: SubmitInput) {
    const owner = DOC_RULES[input.docType].owner;
    const ownerId = owner === 'DRIVER' ? d.driverId : d.defaultVehicleId;
    if (ownerId === null)
      throw refuse('NO_DEFAULT_VEHICLE', 'No vehicle is assigned to you; ask Dispatch to set one');
    return this.submit(
      { userId: d.userId, type: 'DRIVER', actor: driverActorOf(d), correlationId: d.requestId },
      owner,
      ownerId,
      input,
    );
  }

  /** Panel: upload for a driver or vehicle of a warehouse in scope (`logistics.fleet_manage`). */
  async submitByStaff(caller: Caller, input: SubmitInput & { ownerId: string }) {
    const owner = DOC_RULES[input.docType].owner;
    const subject = await this.deps.driversService.subjectOf(owner, input.ownerId);
    const label = owner === 'DRIVER' ? 'Driver' : 'Vehicle';
    if (subject === null) throw new NotFoundError(label);
    requireAt(caller, 'logistics.fleet_manage', subject.warehouseId, label);
    return this.submit(
      {
        userId: caller.userId,
        type: 'STAFF',
        actor: actorOf(caller),
        correlationId: caller.requestId,
      },
      owner,
      input.ownerId,
      input,
    );
  }

  private async submit(by: Submitter, ownerType: OwnerType, ownerId: string, input: SubmitInput) {
    const rule = DOC_RULES[input.docType];
    const today = indiaToday();
    const issues: { path: string; message: string }[] = [];
    let plain: string | null = null;
    if (rule.number === 'last4') {
      if (input.number !== undefined)
        issues.push({
          path: 'body.number',
          message: 'Never send the Aadhaar number; send aadhaarLast4',
        });
      if (input.aadhaarLast4 === undefined)
        issues.push({ path: 'body.aadhaarLast4', message: 'is required for AADHAAR' });
      else plain = input.aadhaarLast4;
    } else {
      if (input.aadhaarLast4 !== undefined)
        issues.push({ path: 'body.aadhaarLast4', message: 'is only for AADHAAR' });
      plain = input.number === undefined ? null : normaliseNumber(input.number);
      if (plain === null && rule.number === 'required')
        issues.push({ path: 'body.number', message: `is required for ${input.docType}` });
    }
    if (plain !== null && !rule.pattern.test(plain))
      issues.push({ path: 'body.number', message: `is not a valid ${input.docType} number` });
    if (rule.expires && input.validUntil === undefined)
      issues.push({ path: 'body.validUntil', message: `is required for ${input.docType}` });
    if (!rule.expires && input.validUntil !== undefined)
      issues.push({ path: 'body.validUntil', message: `${input.docType} has no expiry` });
    if (issues.length > 0) throw new ValidationError(issues);
    if (input.validUntil !== undefined && input.validUntil < today)
      throw refuse('DOCUMENT_EXPIRED', 'This document has already expired; upload the renewed one');

    const file = this.deps.mediaClient.verify(
      input.receipt,
      by.userId,
      'body.receipt',
      'driver_document',
    );
    const pii = this.deps.piiCrypto;
    const hash = plain === null || rule.number === 'last4' ? null : pii.hash(input.docType, plain);
    if (
      input.docType === 'PAN' &&
      hash !== null &&
      (await this.deps.driversService.panTaken(hash, ownerId))
    )
      throw conflict('PAN_IN_USE', 'This PAN belongs to another driver');

    try {
      return await this.deps.runInTransaction(async (tx) => {
        const subject = await this.subject(tx, ownerType, ownerId);
        const owner = { ownerType, ownerId };
        await this.deps.documentsRepository.supersedePending(tx, owner, input.docType);
        const doc = await this.deps.documentsRepository.insert(tx, {
          ownerType,
          ownerId,
          warehouseId: subject.warehouseId,
          docType: input.docType,
          ...(hash === null || plain === null
            ? {}
            : {
                numberCipher: new Uint8Array(pii.encrypt(plain)),
                numberKeyId: pii.keyId,
                numberHash: hash,
              }),
          numberMasked: plain === null ? null : maskNumber(input.docType, plain),
          validUntil: input.validUntil === undefined ? null : toDate(input.validUntil),
          mediaKey: file.key,
          fileName:
            file.fileName ?? `${input.docType.toLowerCase()}.${file.mime.split('/')[1] ?? 'bin'}`,
          size: file.size,
          contentType: file.mime,
          sha256: file.sha256,
          storedSha256: file.storedSha256,
          submittedBy: by.userId,
          submittedByType: by.type,
        });
        await this.deps.auditService.record(tx, by.actor, {
          action: 'document.submitted',
          targetType: 'document',
          targetId: doc.id,
          warehouseId: doc.warehouseId,
          after: auditCopy(doc),
        });
        await this.emit(tx, doc, subject, 'SUBMITTED', by.correlationId);
        return view(doc);
      });
    } catch (error) {
      // Two submissions of one document at the same moment: the second one waits for the first.
      if (isUniqueViolation(error))
        throw conflict('SUBMISSION_IN_PROGRESS', 'This document is being submitted; try again');
      throw error;
    }
  }

  // ── review (four-eyes) ──

  async approve(caller: Caller, id: string, expectedVersion: number) {
    const doc = await this.reviewable(caller, id);
    if (doc.submittedBy === caller.userId && !isSuperAdmin(caller))
      throw new ForbiddenError('You uploaded this document; another reviewer must approve it', {
        details: { reason: 'SAME_PERSON' },
      });
    if (doc.validUntil !== null && (ymd(doc.validUntil) ?? '') < indiaToday())
      throw refuse('DOCUMENT_EXPIRED', 'This document has expired; ask for the renewed one');
    const owner = { ownerType: doc.ownerType, ownerId: doc.ownerId };
    try {
      return await this.deps.runInTransaction(async (tx) => {
        const repo = this.deps.documentsRepository;
        // The old VERIFIED row steps aside first (one VERIFIED per owner + type).
        await repo.supersedeVerified(tx, owner, doc.docType);
        const now = new Date();
        if (
          !(await repo.transition(tx, id, 'UNDER_REVIEW', expectedVersion, {
            status: 'VERIFIED',
            reviewedBy: caller.userId,
            reviewedAt: now,
          }))
        )
          throw versionConflict(null);
        const after = {
          ...doc,
          status: 'VERIFIED' as const,
          reviewedAt: now,
          version: doc.version + 1,
        };
        if (doc.docType === 'PAN' && doc.numberCipher !== null && doc.numberHash !== null)
          await this.deps.driversService.setIdentity(tx, doc.ownerId, {
            pan: {
              cipher: new Uint8Array(doc.numberCipher),
              keyId: doc.numberKeyId ?? this.deps.piiCrypto.keyId,
              hash: doc.numberHash,
              masked: (doc.numberMasked ?? '').slice(-10),
            },
          });
        if (doc.docType === 'AADHAAR' && doc.numberMasked !== null)
          await this.deps.driversService.setIdentity(tx, doc.ownerId, {
            aadhaarLast4: doc.numberMasked.slice(-4),
          });
        await this.deps.auditService.record(tx, actorOf(caller), {
          action: 'document.approved',
          targetType: 'document',
          targetId: id,
          warehouseId: doc.warehouseId,
          before: auditCopy(doc),
          after: auditCopy(after),
        });
        const subject = await this.subject(tx, doc.ownerType, doc.ownerId);
        await this.emit(tx, after, subject, 'APPROVED', caller.requestId);
        await this.recompute(tx, doc.ownerType, doc.ownerId, caller.requestId);
        return view(after);
      });
    } catch (error) {
      if (isUniqueViolation(error) && doc.docType === 'PAN')
        throw conflict('PAN_IN_USE', 'This PAN belongs to another driver');
      throw error;
    }
  }

  async reject(caller: Caller, id: string, input: { reason: string; expectedVersion: number }) {
    const doc = await this.reviewable(caller, id);
    return this.deps.runInTransaction(async (tx) => {
      const now = new Date();
      if (
        !(await this.deps.documentsRepository.transition(
          tx,
          id,
          'UNDER_REVIEW',
          input.expectedVersion,
          {
            status: 'REJECTED',
            rejectReason: input.reason,
            reviewedBy: caller.userId,
            reviewedAt: now,
          },
        ))
      )
        throw versionConflict(null);
      const after = {
        ...doc,
        status: 'REJECTED' as const,
        rejectReason: input.reason,
        reviewedAt: now,
        version: doc.version + 1,
      };
      await this.deps.auditService.record(tx, actorOf(caller), {
        action: 'document.rejected',
        targetType: 'document',
        targetId: id,
        warehouseId: doc.warehouseId,
        before: auditCopy(doc),
        after: auditCopy(after),
        reason: input.reason,
      });
      const subject = await this.subject(tx, doc.ownerType, doc.ownerId);
      await this.emit(tx, after, subject, 'REJECTED', caller.requestId);
      return view(after);
    });
  }

  /** In scope with `drivers.documents_review`, still UNDER_REVIEW. */
  private async reviewable(caller: Caller, id: string): Promise<DocumentRow> {
    const doc = await this.deps.documentsRepository.find(id);
    if (doc === null) throw new NotFoundError('Document');
    requireAt(caller, 'drivers.documents_review', doc.warehouseId, 'Document');
    if (doc.status !== 'UNDER_REVIEW')
      throw conflict('NOT_UNDER_REVIEW', `This document is ${doc.status}`, { status: doc.status });
    return doc;
  }

  // ── reads ──

  /** Driver app "My Documents": one slot per document type (driver + default vehicle). */
  async mine(d: Driver) {
    const rules = await this.deps.settingsService.get('eligibility');
    const owners: { ownerType: OwnerType; ownerId: string }[] = [
      { ownerType: 'DRIVER', ownerId: d.driverId },
    ];
    if (d.defaultVehicleId !== null)
      owners.push({ ownerType: 'VEHICLE', ownerId: d.defaultVehicleId });
    const [rows, vehicle] = await Promise.all([
      this.deps.documentsRepository.ofOwners(owners),
      d.defaultVehicleId === null
        ? null
        : this.deps.driversService.subjectOf('VEHICLE', d.defaultVehicleId),
    ]);
    const today = indiaToday();
    const slot = (ownerId: string, docType: DocType) => {
      const own = rows.filter((r) => r.ownerId === ownerId && r.docType === docType);
      const pending = own.find((r) => r.status === 'UNDER_REVIEW') ?? null;
      const current = own.find((r) => r.status === 'VERIFIED' || r.status === 'EXPIRED') ?? null;
      const rejected = own.find((r) => r.status === 'REJECTED') ?? null;
      const until = ymd(current?.validUntil ?? null);
      const valid = current?.status === 'VERIFIED' && (until === null || until >= today);
      const status =
        pending !== null
          ? 'UNDER_REVIEW'
          : valid
            ? 'VERIFIED'
            : current !== null
              ? 'EXPIRED'
              : rejected !== null
                ? 'REJECTED'
                : 'MISSING';
      return {
        docType,
        required: rules.driver.includes(docType) || rules.vehicle.includes(docType),
        coldOnly: rules.coldDriver.includes(docType),
        status,
        dueInDays:
          valid && until !== null
            ? Math.round((Date.parse(until) - Date.parse(today)) / DAY_MS)
            : null,
        current: current === null ? null : view(current),
        pending: pending === null ? null : view(pending),
        lastRejection:
          rejected === null
            ? null
            : { reason: rejected.rejectReason, at: rejected.reviewedAt?.toISOString() ?? null },
      };
    };
    const vehicleId = d.defaultVehicleId;
    return {
      driver: { items: DRIVER_DOC_TYPES.map((t) => slot(d.driverId, t)) },
      vehicle:
        vehicleId === null
          ? null
          : {
              vehicleId,
              regNo: vehicle?.regNo ?? null,
              items: VEHICLE_DOC_TYPES.map((t) => slot(vehicleId, t)),
            },
    };
  }

  /** One of my documents with a 5-minute file link. */
  async mineOne(d: Driver, id: string) {
    const doc = await this.deps.documentsRepository.find(id);
    const mine =
      doc !== null &&
      ((doc.ownerType === 'DRIVER' && doc.ownerId === d.driverId) ||
        (doc.ownerType === 'VEHICLE' && doc.ownerId === d.defaultVehicleId));
    if (!mine || doc.status === 'SUPERSEDED') throw new NotFoundError('Document');
    const urls = await this.deps.mediaClient.signRead([doc.mediaKey]);
    return { ...view(doc), fileUrl: urls[doc.mediaKey] ?? null };
  }

  /** Review queue / history (owner's home warehouse in scope; pool owners GLOBAL only). */
  async list(
    caller: Caller,
    q: {
      status?: string;
      docType?: string;
      ownerType?: OwnerType;
      ownerId?: string;
      warehouseId?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    const rows = await this.deps.documentsRepository.list(
      {
        ...listWhere(caller, 'drivers.view', q.warehouseId),
        ...(q.status === undefined ? {} : { status: q.status as never }),
        ...(q.docType === undefined ? {} : { docType: q.docType as never }),
        ...(q.ownerType === undefined ? {} : { ownerType: q.ownerType }),
        ...(q.ownerId === undefined ? {} : { ownerId: q.ownerId }),
      },
      q.cursor,
      q.limit + 1,
    );
    const page = rows.slice(0, q.limit);
    const ids = (t: OwnerType) => [
      ...new Set(page.filter((r) => r.ownerType === t).map((r) => r.ownerId)),
    ];
    const [drivers, regNos] = await Promise.all([
      this.deps.warehouseClient.drivers(ids('DRIVER')),
      this.deps.driversService.regNos(ids('VEHICLE')),
    ]);
    return {
      items: page.map((r) => ({
        ...view(r),
        ownerLabel:
          r.ownerType === 'DRIVER'
            ? (drivers.get(r.ownerId)?.name ?? null)
            : (regNos.get(r.ownerId) ?? null),
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /**
   * Review screen: file link, and the typed number in full for a reviewer while the document
   * is UNDER_REVIEW (to compare with the image); otherwise only the mask.
   */
  async detail(caller: Caller, id: string) {
    const doc = await this.deps.documentsRepository.find(id);
    if (doc === null) throw new NotFoundError('Document');
    requireAt(caller, 'drivers.view', doc.warehouseId, 'Document');
    const reviewer =
      doc.warehouseId === null
        ? caller.access.isGlobal('drivers.documents_review')
        : caller.access.can('drivers.documents_review', doc.warehouseId);
    const showNumber = reviewer && doc.status === 'UNDER_REVIEW' && doc.numberCipher !== null;
    const urls = await this.deps.mediaClient.signRead([doc.mediaKey]);
    return {
      ...view(doc),
      number: showNumber ? this.deps.piiCrypto.decrypt(doc.numberCipher as Uint8Array) : null,
      sha256: doc.sha256,
      storedSha256: doc.storedSha256,
      submittedBy: doc.submittedBy,
      reviewedBy: doc.reviewedBy,
      canReview: reviewer && doc.status === 'UNDER_REVIEW' && (doc.submittedBy !== caller.userId || isSuperAdmin(caller)),
      fileUrl: urls[doc.mediaKey] ?? null,
    };
  }

  // ── eligibility ──

  /** Recomputes one owner's eligibility from its standing documents (row-locked in drivers). */
  async recompute(tx: Tx, type: SubjectType, id: string, correlationId: string): Promise<void> {
    await this.deps.driversService.updateEligibility(
      tx,
      type,
      id,
      async (facts) =>
        computeEligibility(
          type,
          await this.deps.documentsRepository.standing(tx, { ownerType: type, ownerId: id }),
          await this.deps.settingsService.get('eligibility', tx),
          facts,
          indiaToday(),
        ),
      correlationId,
    );
  }

  /** After a rules change: every driver and vehicle (one transaction each). */
  async recomputeAll(): Promise<{ recomputed: number }> {
    let n = 0;
    for (const type of ['DRIVER', 'VEHICLE'] as const) {
      let after: string | null = null;
      for (;;) {
        const ids: string[] = await this.deps.driversService.idPage(type, after, PAGE);
        for (const id of ids)
          await this.deps.runInTransaction((tx) =>
            this.recompute(tx, type, id, 'eligibility-recompute'),
          );
        n += ids.length;
        if (ids.length < PAGE) break;
        after = ids.at(-1) ?? null;
      }
    }
    return { recomputed: n };
  }

  // ── events + jobs ──

  /** Owner moved: documents follow (review scope) and eligibility is rechecked. */
  async ownerChanged(
    tx: Tx,
    type: SubjectType,
    id: string,
    warehouseId: string | null,
    correlationId: string,
  ) {
    await this.deps.documentsRepository.setWarehouse(
      tx,
      { ownerType: type, ownerId: id },
      warehouseId,
    );
    await this.recompute(tx, type, id, correlationId);
  }

  /** DPDP: delete every document (files first; idempotent) of the deleted driver. */
  async forgetUser(tx: Tx, userId: string, correlationId: string): Promise<void> {
    const driverId = await this.deps.driversService.driverIdOfUser(tx, userId);
    if (driverId === null) return;
    const owner = { ownerType: 'DRIVER' as const, ownerId: driverId };
    await this.deps.mediaClient.remove(await this.deps.documentsRepository.keysOf(tx, owner));
    const deleted = await this.deps.documentsRepository.deleteOf(tx, owner);
    if (deleted > 0)
      await this.deps.auditService.record(tx, SYSTEM, {
        action: 'document.deleted_for_account',
        targetType: 'driver',
        targetId: driverId,
        after: { documents: deleted },
        reason: 'Account deleted (user.deleted.v1)',
      });
    await this.recompute(tx, 'DRIVER', driverId, correlationId);
  }

  /**
   * Hourly: VERIFIED documents past valid-until → EXPIRED (+ eligibility), then "due soon" notices
   * at the configured day marks (each mark once per document).
   */
  async expireDue(): Promise<{ expired: number; notices: number }> {
    const repo = this.deps.documentsRepository;
    const today = indiaToday();
    const yesterday = new Date(Date.parse(today) - DAY_MS);
    let expired = 0;
    let notices = 0;
    let after: string | null = null;
    for (;;) {
      const rows = await repo.verifiedEnding(null, yesterday, after, PAGE);
      for (const doc of rows)
        expired += await this.deps.runInTransaction(async (tx) => {
          if (!(await repo.transition(tx, doc.id, 'VERIFIED', doc.version, { status: 'EXPIRED' })))
            return 0;
          await this.deps.auditService.record(tx, SYSTEM, {
            action: 'document.expired',
            targetType: 'document',
            targetId: doc.id,
            warehouseId: doc.warehouseId,
            before: auditCopy(doc),
          });
          const subject = await this.subject(tx, doc.ownerType, doc.ownerId);
          await this.emit(tx, doc, subject, 'EXPIRED', 'document-expiry');
          await this.recompute(tx, doc.ownerType, doc.ownerId, 'document-expiry');
          return 1;
        });
      if (rows.length < PAGE) break;
      after = rows.at(-1)?.id ?? null;
    }

    const marks = [...(await this.deps.settingsService.get('documents')).dueSoonDays].sort(
      (a, b) => a - b,
    );
    const horizon = marks.at(-1) ?? 0;
    after = null;
    for (;;) {
      const rows = await repo.verifiedEnding(
        new Date(Date.parse(today)),
        new Date(Date.parse(today) + horizon * DAY_MS),
        after,
        PAGE,
      );
      for (const doc of rows) {
        // validUntil is never null here (the query asks for a range).
        const left = Math.round(((doc.validUntil?.getTime() ?? 0) - Date.parse(today)) / DAY_MS);
        const mark = marks.find((m) => left <= m);
        if (mark === undefined || (doc.noticeDays !== null && doc.noticeDays <= mark)) continue;
        notices += await this.deps.runInTransaction(async (tx) => {
          if (!(await repo.transition(tx, doc.id, 'VERIFIED', doc.version, { noticeDays: mark })))
            return 0;
          const subject = await this.subject(tx, doc.ownerType, doc.ownerId);
          await this.emit(tx, doc, subject, 'DUE_SOON', 'document-expiry');
          return 1;
        });
      }
      if (rows.length < PAGE) break;
      after = rows.at(-1)?.id ?? null;
    }
    return { expired, notices };
  }

  // ── helpers ──

  private async subject(tx: Tx, type: SubjectType, id: string): Promise<Subject> {
    const s = await this.deps.driversService.subjectOf(type, id, tx);
    if (s === null) throw new NotFoundError(type === 'DRIVER' ? 'Driver' : 'Vehicle');
    return s;
  }

  /** `logistics.document_status_changed.v1` (ids only; notification-service tells the driver). */
  private emit(
    tx: Tx,
    doc: Pick<DocumentRow, 'id' | 'ownerType' | 'ownerId' | 'docType' | 'validUntil'>,
    subject: Subject,
    change: LogisticsDocumentChangeV1,
    correlationId: string,
  ) {
    return emitLogisticsEvent(
      tx,
      'logistics.document_status_changed.v1',
      {
        documentId: doc.id,
        ownerType: doc.ownerType,
        ownerId: doc.ownerId,
        userId: subject.userId,
        docType: doc.docType,
        change,
        validUntil: ymd(doc.validUntil),
      },
      correlationId,
    );
  }
}
