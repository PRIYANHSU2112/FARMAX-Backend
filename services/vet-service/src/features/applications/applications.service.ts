import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import { NotFoundError } from '@farmx/common/errors';
import { type RunInTransaction, isUniqueViolation } from '@farmx/database';

import type { AuthClient } from '../../adapters/auth-client.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { PoolVersion } from '../../adapters/pool.js';
import { type Farmer, type Staff, farmerActor, staffActor } from '../../middleware/guards.js';
import { conflict, invalid, toDate, todayIst, ymd } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { OptionsService } from '../options/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { ApplicationsRepository } from './applications.repository.js';
import type {
  ApplicationInput,
  ApplicationStatus,
  ApproveInput,
  StoredDocument,
} from './applications.types.js';

type ApplicationRow = NonNullable<Awaited<ReturnType<ApplicationsRepository['byId']>>>;

/** Phone shown to staff: last 4 digits only (lists, audit). */
const maskPhone = (phone: string): string => `******${phone.slice(-4)}`;

const view = (a: ApplicationRow, urls: Record<string, string> | null) => {
  const docs = a.documents as unknown as StoredDocument[];
  return {
    id: a.id,
    status: a.status,
    name: a.name,
    phone: maskPhone(a.phone),
    email: a.email,
    degrees: a.degrees,
    title: a.title,
    about: a.about,
    specialities: a.specialities,
    languages: a.languages,
    territoryCodes: a.territoryCodes,
    modes: a.modes,
    practiceSince: a.practiceSince,
    clinic: { name: a.clinicName, address: a.clinicAddress },
    registration: {
      no: a.registrationNo,
      council: a.council,
      validTill: ymd(a.registrationValidTill),
    },
    documents: docs.map((d) => ({
      type: d.type,
      title: d.title,
      mime: d.mime,
      url: urls === null ? null : (urls[d.key] ?? null),
    })),
    decidedAt: a.decidedAt?.toISOString() ?? null,
    rejectReason: a.rejectReason,
    vetId: a.vetId,
    createdAt: a.createdAt.toISOString(),
  };
};

/**
 * Freelance vet applications (D-63 phase 2). The applicant is signed in; the phone comes from
 * auth (verified), never from the request. One SUBMITTED application per applicant and per
 * phone. Approval is maker ≠ checker: the approver is not the applicant and does not link
 * their own account; approving creates the vet profile (registration verified by the approver)
 * in the same transaction.
 */
export class ApplicationsService {
  constructor(
    private readonly deps: {
      config: { SLA_HOLIDAYS?: string };
      applicationsRepository: ApplicationsRepository;
      runInTransaction: RunInTransaction;
      auditService: AuditService;
      optionsService: OptionsService;
      settingsService: SettingsService;
      vetsService: VetsService;
      authClient: AuthClient;
      mediaClient: MediaClient;
      poolVersion: PoolVersion;
    },
  ) {}

  private get repo() {
    return this.deps.applicationsRepository;
  }

  async apply(farmer: Farmer, input: ApplicationInput) {
    const { authClient, optionsService, mediaClient, runInTransaction, auditService } = this.deps;
    const contact = await authClient.contact(farmer.userId);
    if (contact?.phone === null || contact?.phone === undefined || !contact.phoneVerified)
      throw conflict('PHONE_NOT_VERIFIED', 'Verify your phone number before applying');
    if (input.registrationValidTill < todayIst())
      throw invalid('body.registrationValidTill', 'the registration has expired');
    if (!input.documents.some((d) => d.type === 'CERTIFICATE'))
      throw invalid('body.documents', 'attach your council registration certificate');
    await optionsService.requireCodes('SPECIALITY', input.specialities, 'body.specialities');
    await optionsService.requireCodes('LANGUAGE', input.languages, 'body.languages');
    const documents: StoredDocument[] = input.documents.map((d, i) => {
      const file = mediaClient.verify(d.receipt, farmer.userId, `body.documents.${i}.receipt`);
      return { type: d.type, title: d.title, key: file.key, mime: file.mime, size: file.size };
    });
    const phone = contact.phone;
    try {
      return await runInTransaction(async (tx) => {
        const row = await this.repo.create(tx, {
          applicantUserId: farmer.userId,
          phone,
          name: input.name,
          email: input.email ?? null,
          degrees: input.degrees,
          title: input.title ?? null,
          about: input.about ?? null,
          specialities: input.specialities,
          languages: input.languages,
          territoryCodes: input.territoryCodes ?? [],
          modes: input.modes,
          practiceSince: input.practiceSince ?? null,
          clinicName: input.clinicName ?? null,
          clinicAddress: input.clinicAddress ?? null,
          registrationNo: input.registrationNo,
          council: input.council,
          registrationValidTill: toDate(input.registrationValidTill),
          documents: documents as unknown as object,
        });
        await auditService.record(tx, farmerActor(farmer), {
          action: 'vet_application.submitted',
          targetType: 'vet_application',
          targetId: row.id,
          after: {
            registrationNo: row.registrationNo,
            council: row.council,
            documents: documents.length,
          },
        });
        return view(row, null);
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('APPLICATION_PENDING', 'You already have an application under review');
      throw err;
    }
  }

  async mine(farmer: Farmer) {
    return (await this.repo.mine(farmer.userId)).map((a) => view(a, null));
  }

  /** D-76 #74: vet applications waiting for a decision (one working day). */
  reviewSla(range: StatsRange): Promise<ApprovalSla> {
    return approvalSlaOf(
      range,
      (gte, lt) => this.deps.applicationsRepository.slaRows(gte, lt),
      this.deps.config.SLA_HOLIDAYS,
    );
  }

  async list(q: { status?: ApplicationStatus; cursor?: string; limit: number }) {
    const rows = await this.repo.list({ ...q, take: q.limit + 1 });
    const items = rows.slice(0, q.limit).map((a) => view(a, null));
    return {
      items,
      nextCursor: rows.length > q.limit ? (items.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async get(id: string) {
    const a = await this.repo.byId(id);
    if (a === null) throw new NotFoundError('Application');
    const urls = await this.deps.mediaClient.signRead(
      (a.documents as unknown as StoredDocument[]).map((d) => d.key),
    );
    return view(a, urls);
  }

  async approve(staff: Staff, id: string, input: ApproveInput) {
    const { vetsService, optionsService, settingsService, runInTransaction, auditService } =
      this.deps;
    const a = await this.repo.byId(id);
    if (a === null) throw new NotFoundError('Application');
    if (a.status !== 'SUBMITTED')
      throw conflict('ALREADY_DECIDED', `This application is ${a.status}`);
    if (a.applicantUserId === staff.userId || input.userId === staff.userId)
      throw conflict(
        'MAKER_CHECKER',
        'You cannot approve your own application or link your own account',
      );
    const nodeId = input.kind === 'WAREHOUSE' ? (input.nodeId ?? null) : null;
    vetsService.requireManage(staff, { kind: input.kind, nodeId });
    if (ymd(a.registrationValidTill) < todayIst())
      throw conflict('REGISTRATION_EXPIRED', 'The registration in this application has expired');
    await vetsService.requireStaffUser(input.userId);
    await optionsService.requireCodes('SPECIALITY', a.specialities, 'application.specialities');
    await optionsService.requireCodes('LANGUAGE', a.languages, 'application.languages');
    const fee = input.fee ?? Number((await settingsService.snapshot()).defaultFee);
    const docs = a.documents as unknown as StoredDocument[];
    try {
      const vetId = await runInTransaction(async (tx) => {
        // Claim the application FIRST: a parallel approver blocks on this row, then gets 409.
        if (!(await this.repo.decide(tx, id, 'APPROVED', staff.userId, {})))
          throw conflict('ALREADY_DECIDED', 'This application was decided by someone else');
        const vet = await vetsService.createFromApplication(tx, staff, {
          applicantUserId: a.applicantUserId,
          userId: input.userId,
          kind: input.kind,
          nodeId,
          name: a.name,
          degrees: a.degrees,
          title: a.title,
          about: a.about,
          specialities: a.specialities,
          languages: a.languages,
          territoryCodes: a.territoryCodes,
          serviceTypes: input.serviceTypes,
          modes: a.modes,
          clinicName: a.clinicName,
          clinicAddress: a.clinicAddress,
          practiceSince: a.practiceSince,
          registrationNo: a.registrationNo,
          council: a.council,
          registrationValidTill: ymd(a.registrationValidTill),
          fee,
          documents: docs.map((d) => ({ type: d.type, title: d.title, key: d.key, mime: d.mime })),
        });
        await this.repo.setVetId(tx, id, vet.id);
        await auditService.record(tx, staffActor(staff), {
          action: 'vet_application.approved',
          targetType: 'vet_application',
          targetId: id,
          after: { vetId: vet.id, kind: input.kind, nodeId, userId: input.userId },
        });
        await auditService.record(tx, staffActor(staff), {
          action: 'vet.created_from_application',
          targetType: 'vet',
          targetId: vet.id,
          after: { applicationId: id, registrationNo: a.registrationNo, council: a.council },
        });
        return vet.id;
      });
      await this.deps.poolVersion.bump();
      return { ...(await this.get(id)), vetId };
    } catch (err) {
      throw vetsService.uniqueConflict(err);
    }
  }

  async reject(staff: Staff, id: string, reason: string) {
    const a = await this.repo.byId(id);
    if (a === null) throw new NotFoundError('Application');
    if (a.applicantUserId === staff.userId)
      throw conflict('MAKER_CHECKER', 'You cannot decide your own application');
    await this.deps.runInTransaction(async (tx) => {
      if (!(await this.repo.decide(tx, id, 'REJECTED', staff.userId, { rejectReason: reason })))
        throw conflict('ALREADY_DECIDED', `This application is ${a.status}`);
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'vet_application.rejected',
        targetType: 'vet_application',
        targetId: id,
        reason,
      });
    });
    return this.get(id);
  }
}
