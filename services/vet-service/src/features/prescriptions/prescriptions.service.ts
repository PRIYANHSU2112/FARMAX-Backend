import type { StatsRange } from '@farmx/common/stats';
import { type ApprovalSla, approvalSlaOf } from '@farmx/common/metrics';
import { NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import { VET_EVENTS } from '@farmx/infra/events';

import { emitVetEvent } from '../../adapters/events.js';
import type { FarmAccess } from '../../adapters/farm-access.js';
import type { FarmClient } from '../../adapters/farm-client.js';
import type { MediaClient } from '../../adapters/media-client.js';
import type { ClinicalFacts, ProductClient } from '../../adapters/product-client.js';
import type { RxSigner } from '../../adapters/signing.js';
import type { VetConfig } from '../../config/index.js';
import { canMove } from '../../adapters/transitions.js';
import { type Farmer, type Staff, farmerActor, staffActor } from '../../middleware/guards.js';
import {
  addDays,
  conflict,
  invalid,
  toDate,
  todayIst,
  versionConflict,
  ymd,
} from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { ChatService } from '../chat/index.js';
import type { ClinicalService } from '../clinical/index.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { DispensingService } from '../dispensing/index.js';
import type { RepeatsService } from '../repeats/index.js';
import type { WithdrawalsService } from '../withdrawals/index.js';
import type { FlocksService } from '../flocks/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetRow, VetsService } from '../vets/index.js';
import type {
  ItemRow,
  PrescriptionsRepository,
  RxFlockRow,
  RxRow,
} from './prescriptions.repository.js';
import {
  type WarningOut,
  computeQuantity,
  moleculeOf,
  safeDates,
  signedPayloadOf,
  timesPerDayOf,
  unacknowledged,
  warningsFor,
  withdrawalOf,
} from './prescriptions.rules.js';
import {
  type DraftInput,
  LIVE_RX,
  OUTSIDE_RX_TRANSITIONS,
  type OutcomeInput,
  type OutsideInput,
  RX_TRANSITIONS,
  type RxStatus,
  type TemplateInput,
  type WarningAck,
} from './prescriptions.types.js';

const MAX_LINES = 12;
const QR_EXTRA_DAYS = 365;
const KIND_OF = { image: 'IMAGE', video: 'VIDEO', document: 'PDF' } as const;

interface PreparedFlock {
  shedId: string;
  flockId: string;
  shedName: string;
  birdType: string;
  ageDays: number;
  strengthSnapshot: number;
  affectedCount: number;
}

interface PreparedLine {
  lineNo: number;
  product: ClinicalFacts;
  row: Omit<Parameters<PrescriptionsRepository['replaceChildren']>[2][number], never>;
}

/** The quote / draft / issue preview of a line. */
const lineView = (l: PreparedLine) => ({
  lineNo: l.lineNo,
  variantId: l.product.variantId,
  productName: l.product.productName,
  activeText: l.row.activeText,
  packSize: l.product.packSize,
  packUnit: l.product.packUnit,
  isAntimicrobial: l.row.isAntimicrobial,
  dose: l.row.dose as string,
  doseUnit: l.row.doseUnit,
  route: l.row.route,
  frequency: l.row.frequency,
  durationDays: l.row.durationDays,
  prescribedQty: l.row.prescribedQty as string,
  formula: l.row.formulaText,
  withdrawalEggDays: l.row.withdrawalEggDays,
  withdrawalMeatDays: l.row.withdrawalMeatDays,
  labelEggDays: l.row.labelEggDays ?? null,
  labelMeatDays: l.row.labelMeatDays ?? null,
});

/**
 * Prescriptions (D-63 phase 5), write side: templates, quote (quantities + warnings preview),
 * drafts, issue = sign (FOR SHARE on the vet row: a registration block waits; per-year RX number;
 * HMAC over canonical JSON; signed columns frozen by trigger), supersede (a new draft that replaces
 * the old one when issued), cancel (never blocked, #33), outcome, outside prescriptions, expiry.
 */
export class PrescriptionsService {
  constructor(
    private readonly deps: {
      prescriptionsRepository: PrescriptionsRepository;
      runInTransaction: RunInTransaction;
      vetsService: VetsService;
      consultationsService: ConsultationsService;
      clinicalService: ClinicalService;
      flocksService: FlocksService;
      chatService: ChatService;
      productClient: ProductClient;
      farmClient: FarmClient;
      farmAccess: FarmAccess;
      mediaClient: MediaClient;
      settingsService: SettingsService;
      auditService: AuditService;
      dispensingService: DispensingService;
      repeatsService: RepeatsService;
      withdrawalsService: WithdrawalsService;
      rxSigner: RxSigner;
      config: Readonly<VetConfig>;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.prescriptionsRepository;
  }

  // ── doctor: drafting ──

  /** POST /prescriptions/quote: quantities, withdrawal and warnings — nothing is saved. */
  async quote(staff: Staff, input: DraftInput) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const p = await this.prepare(vet, input, null);
    return {
      flocks: p.flocks,
      treatedBirds: p.treatedBirds,
      isAntimicrobial: p.isAntimicrobial,
      items: p.lines.map(lineView),
      warnings: p.warnings,
      safeDates: safeDates(
        todayIst(),
        p.lines.map((l) => l.row),
      ),
    };
  }

  /** POST /prescriptions: a DRAFT (not visible to the farmer until issued). */
  async createDraft(staff: Staff, input: DraftInput) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    if (input.supersedesId !== undefined)
      await this.requireSupersedable(vet.id, input.supersedesId, input.farmId);
    const p = await this.prepare(vet, input, null);
    const s = await this.deps.settingsService.snapshot();
    const farm = await this.deps.farmClient.view(input.farmId);
    if (farm === null) throw new NotFoundError('Farm');
    const id = await this.deps.runInTransaction(async (tx) => {
      const rx = await this.repo.createRx(tx, {
        farmId: input.farmId,
        farmerUserId: farm.owner.userId,
        vetId: vet.id,
        consultationId: input.consultationId ?? null,
        provisionalDiagnosis: input.provisionalDiagnosis,
        isAntimicrobial: p.isAntimicrobial,
        notes: input.notes ?? null,
        validDays: input.validDays ?? s.rxValidityDays,
        ...(input.repeat === undefined ? {} : { repeatConfig: input.repeat }),
        supersedesId: input.supersedesId ?? null,
        createdBy: staff.userId,
      });
      await this.repo.replaceChildren(
        tx,
        rx.id,
        p.lines.map((l) => l.row),
        p.flocks,
      );
      await this.repo.replaceShownWarnings(tx, rx.id, p.warnings);
      return rx.id;
    });
    return this.vetDetail(id);
  }

  /** PUT /prescriptions/{id} (DRAFT only, If-Match): replaces lines / flocks / fields. */
  async updateDraft(staff: Staff, id: string, ifMatch: number, input: DraftInput) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const rx = await this.ownRx(vet.id, id);
    if (rx.status !== 'DRAFT')
      throw conflict('NOT_A_DRAFT', 'An issued prescription is changed by superseding it');
    if (input.farmId !== rx.farmId) throw invalid('body.farmId', 'cannot change on a draft');
    const p = await this.prepare(vet, input, rx.id);
    const s = await this.deps.settingsService.snapshot();
    await this.deps.runInTransaction(async (tx) => {
      const updated = await this.repo.update(
        tx,
        id,
        { status: 'DRAFT', version: ifMatch },
        {
          consultationId: input.consultationId ?? null,
          provisionalDiagnosis: input.provisionalDiagnosis,
          isAntimicrobial: p.isAntimicrobial,
          notes: input.notes ?? null,
          validDays: input.validDays ?? s.rxValidityDays,
          repeatConfig: input.repeat ?? undefined,
        },
      );
      if (updated === null) throw versionConflict(rx.version);
      await this.repo.replaceChildren(
        tx,
        id,
        p.lines.map((l) => l.row),
        p.flocks,
      );
      await this.repo.replaceShownWarnings(tx, id, p.warnings);
    });
    return this.vetDetail(id);
  }

  /**
   * POST /prescriptions/{id}/issue {acknowledgements[]}: every current warning needs an
   * acknowledgement with a reason (409 WARNINGS_UNACKNOWLEDGED). Signs and freezes the Rx; a
   * draft that supersedes another moves that one to SUPERSEDED in the same transaction.
   */
  async issue(staff: Staff, id: string, acks: readonly WarningAck[]) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const rx = await this.ownRx(vet.id, id);
    if (rx.status !== 'DRAFT')
      throw conflict('NOT_A_DRAFT', `A ${rx.status} prescription cannot be issued`);
    const [items, flocks] = await Promise.all([this.repo.itemsOf([id]), this.repo.flocksOf([id])]);
    if (items.length === 0 || flocks.length === 0)
      throw invalid('items', 'a prescription needs flocks and items');
    for (const f of flocks) {
      const live = await this.deps.flocksService.viewFor(f.flockId);
      if (live?.status !== 'ACTIVE')
        throw conflict('FLOCK_CLOSED', `${f.shedName}: the flock is no longer active`);
    }
    const warnings = await this.currentWarnings(id, items, flocks, rx.supersedesId);
    const missing = unacknowledged(warnings, acks);
    if (missing.length > 0)
      throw conflict(
        'WARNINGS_UNACKNOWLEDGED',
        'Acknowledge every warning with a reason before issuing',
        {
          warnings: missing,
        },
      );
    const today = todayIst();
    const validTill = addDays(today, rx.validDays);
    if (rx.repeatConfig !== null) {
      const r = rx.repeatConfig as { everyDays: number; totalCycles: number };
      const lastDue = addDays(today, r.everyDays * (r.totalCycles - 1));
      if (validTill < lastDue)
        throw invalid(
          'validDays',
          `must cover the last repeat cycle (${lastDue}); RX_VALIDITY_TOO_SHORT`,
        );
    }
    const issued = await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lockById(tx, id);
      if (cur?.status !== 'DRAFT')
        throw conflict('NOT_A_DRAFT', 'The prescription changed; reload');
      const v = await this.deps.vetsService.lockShare(tx, vet.id);
      if (
        v.status !== 'ACTIVE' ||
        v.registrationVerifiedAt === null ||
        ymd(v.registrationValidTill) < today
      )
        throw conflict(
          'VET_CANNOT_PRESCRIBE',
          'Your profile or registration does not allow prescribing now',
        );
      const rxNo = await this.deps.consultationsService.nextDocNumber(tx, 'RX');
      const issuedAt = new Date();
      const payload = signedPayloadOf({
        rxNo,
        farmId: cur.farmId,
        vetId: vet.id,
        vetRegistration: { council: v.council, no: v.registrationNo },
        consultationId: cur.consultationId,
        issuedAt,
        validTill,
        provisionalDiagnosis: cur.provisionalDiagnosis,
        isAntimicrobial: cur.isAntimicrobial,
        flocks: flocks.map((f) => ({
          flockId: f.flockId,
          shedName: f.shedName,
          birdType: f.birdType,
          strengthSnapshot: f.strengthSnapshot,
          affectedCount: f.affectedCount,
        })),
        items: items.map((i) => ({
          lineNo: i.lineNo,
          variantId: i.variantId,
          productName: i.productName,
          activeText: i.activeText,
          dose: i.dose.toFixed(3),
          doseUnit: i.doseUnit,
          route: i.route,
          frequency: i.frequency,
          durationDays: i.durationDays,
          prescribedQty: i.prescribedQty.toFixed(3),
          packUnit: i.packUnit,
          withdrawalEggDays: i.withdrawalEggDays,
          withdrawalMeatDays: i.withdrawalMeatDays,
        })),
      });
      const sig = this.deps.rxSigner.sign(payload);
      if (cur.supersedesId !== null) {
        const old = await this.repo.lockById(tx, cur.supersedesId);
        if (old !== null && LIVE_RX.includes(old.status))
          await this.repo.update(
            tx,
            old.id,
            { status: old.status },
            {
              status: 'SUPERSEDED',
              prevStatus: old.status,
              statusReason: `Superseded by ${rxNo}`,
              supersededById: cur.id,
            },
          );
        await this.deps.repeatsService.cancelForRxInTx(
          tx,
          cur.supersedesId,
          `Superseded by ${rxNo}`,
        );
      }
      const after = await this.repo.update(
        tx,
        id,
        { status: 'DRAFT' },
        {
          status: 'ACTIVE',
          prevStatus: 'DRAFT',
          rxNo,
          issuedAt,
          validTill: toDate(validTill),
          signatureHash: sig.hash,
          signKid: sig.kid,
          signedPayload: payload,
        },
      );
      if (after === null) throw conflict('NOT_A_DRAFT', 'The prescription changed; reload');
      await this.repo.overrideWarnings(
        tx,
        id,
        warnings.map((w) => ({
          ...w,
          overrideReason:
            acks
              .find((a) => a.type === w.type && (a.lineNo ?? null) === w.lineNo)
              ?.overrideReason.trim() ?? '',
        })),
      );
      await this.repo.createToken(
        {
          kind: 'RX',
          targetId: id,
          scope: { qr: true },
          createdBy: staff.userId,
          expiresAt: new Date(toDate(validTill).getTime() + QR_EXTRA_DAYS * 86_400_000),
        },
        tx,
      );
      if (cur.repeatConfig !== null)
        await this.deps.repeatsService.createForRxInTx(
          tx,
          after,
          cur.repeatConfig as { everyDays: number; totalCycles: number },
        );
      await this.deps.withdrawalsService.createForRxInTx(tx, after, items, flocks);
      const dates = safeDates(today, items);
      await this.deps.chatService.postCard(
        tx,
        { farmId: cur.farmId, vetId: vet.id, farmerUserId: cur.farmerUserId },
        {
          type: 'RX_ISSUED',
          data: {
            rxId: id,
            rxNo,
            itemCount: items.length,
            eggsSafeOn: dates.eggsSafeOn,
            meatSafeOn: dates.meatSafeOn,
          },
        },
        cur.consultationId,
      );
      await emitVetEvent(
        tx,
        VET_EVENTS.prescriptionIssued,
        {
          rxId: id,
          rxNo,
          farmId: cur.farmId,
          farmerUserId: cur.farmerUserId,
          vetId: vet.id,
          consultationId: cur.consultationId,
          itemCount: items.length,
          isAntimicrobial: cur.isAntimicrobial,
          validTill,
        },
        `rx:${id}`,
      );
      await this.deps.auditService.record(tx, staffActor(staff, 'VET'), {
        action: 'prescription.issued',
        targetType: 'prescription',
        targetId: id,
        farmId: cur.farmId,
        after: { rxNo, validTill, warnings: warnings.length },
      });
      return after;
    });
    this.deps.logger.info({ rxId: id, rxNo: issued.rxNo }, 'prescription issued');
    if (issued.supersedesId !== null)
      await this.deps.repeatsService.finishCancelForRx(issued.supersedesId);
    return this.vetDetail(id);
  }

  /** POST /prescriptions/{id}/supersede {reason}: a DRAFT copy that replaces this Rx when issued. */
  async supersede(staff: Staff, id: string, reason: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const rx = await this.ownRx(vet.id, id);
    if (!LIVE_RX.includes(rx.status))
      throw conflict('NOT_IN_FORCE', `A ${rx.status} prescription cannot be superseded`);
    const [items, flocks] = await Promise.all([this.repo.itemsOf([id]), this.repo.flocksOf([id])]);
    const copyId = await this.deps.runInTransaction(async (tx) => {
      const copy = await this.repo.createRx(tx, {
        farmId: rx.farmId,
        farmerUserId: rx.farmerUserId,
        vetId: vet.id,
        consultationId: rx.consultationId,
        provisionalDiagnosis: rx.provisionalDiagnosis,
        isAntimicrobial: rx.isAntimicrobial,
        notes: reason,
        validDays: rx.validDays,
        supersedesId: rx.id,
        createdBy: staff.userId,
      });
      await this.repo.replaceChildren(
        tx,
        copy.id,
        items.map((i) => ({
          lineNo: i.lineNo,
          variantId: i.variantId,
          productId: i.productId,
          productName: i.productName,
          manufacturerName: i.manufacturerName,
          activeText: i.activeText,
          molecules: i.molecules,
          imageUrl: i.imageUrl,
          packSize: i.packSize,
          packUnit: i.packUnit,
          isAntimicrobial: i.isAntimicrobial,
          dose: i.dose,
          doseUnit: i.doseUnit,
          route: i.route,
          frequency: i.frequency,
          timesPerDay: i.timesPerDay,
          durationDays: i.durationDays,
          calcInputs: i.calcInputs as object,
          formulaText: i.formulaText,
          prescribedQty: i.prescribedQty,
          labelEggDays: i.labelEggDays,
          labelMeatDays: i.labelMeatDays,
          withdrawalEggDays: i.withdrawalEggDays,
          withdrawalMeatDays: i.withdrawalMeatDays,
          overrideReason: i.overrideReason,
          instructions: i.instructions,
        })),
        flocks.map((f) => ({
          shedId: f.shedId,
          flockId: f.flockId,
          shedName: f.shedName,
          birdType: f.birdType,
          ageDays: f.ageDays,
          strengthSnapshot: f.strengthSnapshot,
          affectedCount: f.affectedCount,
        })),
      );
      return copy.id;
    });
    return this.vetDetail(copyId);
  }

  /** Cancel (vet: own Rx; admin: any visible). Never blocked by open reservations (#33). */
  async cancel(actor: { staff: Staff; asVet: boolean }, id: string, reason: string) {
    const rx = await this.repo.byId(id);
    if (rx === null) throw new NotFoundError('Prescription');
    if (actor.asVet) {
      const vet = await this.deps.vetsService.vetOfUser(actor.staff.userId);
      if (rx.vetId !== vet.id) throw new NotFoundError('Prescription');
    } else await this.deps.vetsService.visibleVet(actor.staff, rx.vetId, 'vets.manage');
    if (!canMove(RX_TRANSITIONS, rx.status, 'CANCELLED'))
      throw conflict('INVALID_TRANSITION', `A ${rx.status} prescription cannot be cancelled`);
    await this.deps.runInTransaction(async (tx) => {
      const cur = await this.repo.lockById(tx, id);
      if (cur === null || !canMove(RX_TRANSITIONS, cur.status, 'CANCELLED'))
        throw conflict('INVALID_TRANSITION', 'The prescription changed; reload');
      await this.repo.update(
        tx,
        id,
        { status: cur.status },
        { status: 'CANCELLED', prevStatus: cur.status, statusReason: reason },
      );
      await this.deps.repeatsService.cancelForRxInTx(tx, id, `Prescription cancelled: ${reason}`);
      await this.deps.auditService.record(
        tx,
        staffActor(actor.staff, actor.asVet ? 'VET' : 'STAFF'),
        {
          action: 'prescription.cancelled',
          targetType: 'prescription',
          targetId: id,
          farmId: cur.farmId,
          before: { status: cur.status },
          after: { status: 'CANCELLED' },
          reason,
        },
      );
    });
    await this.deps.repeatsService.finishCancelForRx(id);
    return { rxId: id, status: 'CANCELLED' as RxStatus };
  }

  /** PUT /prescriptions/{id}/outcome (If-Match: 0 creates): the medical record. */
  async putOutcome(staff: Staff, id: string, ifMatch: number, input: OutcomeInput) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const rx = await this.ownRx(vet.id, id);
    if (rx.status === 'DRAFT') throw conflict('NOT_ISSUED', 'Issue the prescription first');
    const data = {
      ...(input.initialAssessment === undefined
        ? {}
        : { initialAssessment: input.initialAssessment }),
      ...(input.recoveryRatePct === undefined ? {} : { recoveryRatePct: input.recoveryRatePct }),
      ...(input.mortalityStoppedDay === undefined
        ? {}
        : { mortalityStoppedDay: input.mortalityStoppedDay }),
      ...(input.waterIntakePct === undefined ? {} : { waterIntakePct: input.waterIntakePct }),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
      ...(input.clearanceCertifiedOn === undefined
        ? {}
        : {
            clearanceCertifiedOn:
              input.clearanceCertifiedOn === null ? null : toDate(input.clearanceCertifiedOn),
          }),
      ...(input.clearanceText === undefined ? {} : { clearanceText: input.clearanceText }),
      updatedBy: staff.userId,
    };
    await this.deps.runInTransaction(async (tx) => {
      const current = await this.repo.outcome(id);
      if (current === null) {
        if (ifMatch !== 0) throw versionConflict(null);
        await this.repo.createOutcome(tx, { rxId: id, ...data, version: 1 });
        return;
      }
      if ((await this.repo.updateOutcome(tx, id, ifMatch, data)) === null)
        throw versionConflict(current.version);
    });
    const o = await this.repo.outcome(id);
    return { rxId: id, outcome: o, version: o?.version ?? 0 };
  }

  // ── templates ──

  async templates(activeOnly: boolean) {
    const rows = await this.repo.templates(activeOnly);
    const items = await this.repo.templateItems(rows.map((t) => t.id));
    return rows.map((t) => ({
      templateId: t.id,
      name: t.name,
      diseaseCode: t.diseaseCode,
      notes: t.notes,
      active: t.active,
      version: t.version,
      items: items
        .filter((i) => i.templateId === t.id)
        .map((i) => ({
          lineNo: i.lineNo,
          variantId: i.variantId,
          dose: i.dose.toFixed(3),
          doseUnit: i.doseUnit,
          route: i.route,
          frequency: i.frequency,
          durationDays: i.durationDays,
          withdrawalEggDays: i.withdrawalEggDays,
          withdrawalMeatDays: i.withdrawalMeatDays,
          instructions: i.instructions,
        })),
    }));
  }

  async createTemplate(staff: Staff, input: TemplateInput) {
    await this.checkTemplateVariants(input);
    const id = await this.deps.runInTransaction(async (tx) => {
      const t = await this.repo.createTemplate(tx, {
        name: input.name,
        diseaseCode: input.diseaseCode ?? null,
        notes: input.notes ?? null,
        createdBy: staff.userId,
        version: 1,
      });
      await this.repo.replaceTemplateItems(tx, t.id, templateRows(input));
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'rx_template.created',
        targetType: 'rx_template',
        targetId: t.id,
        after: { name: input.name, items: input.items.length },
      });
      return t.id;
    });
    return (await this.templates(false)).find((t) => t.templateId === id);
  }

  async updateTemplate(
    staff: Staff,
    id: string,
    ifMatch: number,
    input: Partial<TemplateInput> & { active?: boolean },
  ) {
    const t = await this.repo.templateById(id);
    if (t === null) throw new NotFoundError('Template');
    if (input.items !== undefined) await this.checkTemplateVariants({ items: input.items });
    await this.deps.runInTransaction(async (tx) => {
      const updated = await this.repo.updateTemplate(tx, id, ifMatch, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.diseaseCode === undefined ? {} : { diseaseCode: input.diseaseCode }),
        ...(input.notes === undefined ? {} : { notes: input.notes }),
        ...(input.active === undefined ? {} : { active: input.active }),
      });
      if (updated === null) throw versionConflict(t.version);
      if (input.items !== undefined)
        await this.repo.replaceTemplateItems(tx, id, templateRows(input as TemplateInput));
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'rx_template.updated',
        targetType: 'rx_template',
        targetId: id,
        after: { ...input, items: input.items?.length },
      });
    });
    return (await this.templates(false)).find((x) => x.templateId === id);
  }

  // ── outside prescriptions ──

  /** Farmer: POST /outside-prescriptions {farmId, flockId?, files[], note?}. */
  async uploadOutside(farmer: Farmer, input: OutsideInput) {
    await this.deps.farmAccess.require(farmer.userId, input.farmId, 'write');
    if (input.flockId !== undefined)
      await this.deps.flocksService.snapshotFor(input.farmId, input.flockId);
    const files = input.files.map((r, i) => {
      const f = this.deps.mediaClient.verify(
        r,
        farmer.userId,
        `body.files.${String(i)}`,
        'vet_clinical',
      );
      return {
        key: f.key,
        kind: KIND_OF[f.kind],
        mime: f.mime,
        size: f.size,
        fileName: f.fileName,
      };
    });
    const row = await this.deps.runInTransaction(async (tx) => {
      const o = await this.repo.createOutside(tx, {
        farmId: input.farmId,
        farmerUserId: farmer.userId,
        flockId: input.flockId ?? null,
        note: input.note ?? null,
        files,
      });
      await this.deps.auditService.record(tx, farmerActor(farmer), {
        action: 'outside_rx.uploaded',
        targetType: 'outside_rx',
        targetId: o.id,
        farmId: input.farmId,
        after: { files: files.length },
      });
      return o;
    });
    return outsideView(row);
  }

  async listOutsideForFarmer(
    farmer: Farmer,
    farmId: string,
    cursor: string | undefined,
    limit: number,
  ) {
    await this.deps.farmAccess.require(farmer.userId, farmId);
    const rows = await this.repo.listOutside({
      farmId,
      ...(cursor === undefined ? {} : { cursor }),
      take: limit + 1,
    });
    return page(rows.map(outsideView), limit, (o) => o.outsideRxId);
  }

  /** Admin: POST /outside-prescriptions/{id}/assign {reviewerVetId} (UPLOADED → UNDER_REVIEW, or reassign). */
  async assignOutside(staff: Staff, id: string, reviewerVetId: string) {
    const o = await this.repo.outsideById(id);
    if (o === null) throw new NotFoundError('Outside prescription');
    const vet = await this.deps.vetsService.visibleVet(staff, reviewerVetId, 'vets.manage');
    if (vet.status !== 'ACTIVE' || vet.userId === null)
      throw conflict('VET_NOT_ACTIVE', 'That vet cannot review now');
    if (vet.userId === o.farmerUserId)
      throw conflict('SOD_VIOLATION', 'The reviewer cannot be the uploader');
    await this.deps.runInTransaction(async (tx) => {
      const ok =
        o.status === 'UPLOADED'
          ? (await this.repo.moveOutside(tx, id, 'UPLOADED', 'UNDER_REVIEW', {
              reviewerVetId,
              assignedBy: staff.userId,
            })) !== null
          : o.status === 'UNDER_REVIEW' &&
            (await this.repo.assignOutside(tx, id, 'UNDER_REVIEW', {
              reviewerVetId,
              assignedBy: staff.userId,
            }));
      if (!ok)
        throw conflict(
          'INVALID_TRANSITION',
          `A ${o.status} outside prescription cannot be assigned`,
        );
      await this.deps.auditService.record(tx, staffActor(staff), {
        action: 'outside_rx.assigned',
        targetType: 'outside_rx',
        targetId: id,
        farmId: o.farmId,
        after: { reviewerVetId },
      });
    });
    return outsideView((await this.repo.outsideById(id)) ?? o);
  }

  /** D-76 #74: outside prescriptions waiting for a vet (one working day). */
  outsideSla(range: StatsRange): Promise<ApprovalSla> {
    return approvalSlaOf(
      range,
      (gte, lt) => this.deps.prescriptionsRepository.outsideSlaRows(gte, lt),
      this.deps.config.SLA_HOLIDAYS,
    );
  }

  async listOutsideForStaff(q: {
    status?: 'UPLOADED' | 'UNDER_REVIEW' | 'COUNTERSIGNED' | 'REJECTED';
    reviewerVetId?: string;
    cursor?: string;
    limit: number;
  }) {
    const rows = await this.repo.listOutside({ ...q, take: q.limit + 1 });
    return page(rows.map(outsideView), q.limit, (o) => o.outsideRxId);
  }

  async listOutsideForVet(
    staff: Staff,
    status: 'UNDER_REVIEW' | 'COUNTERSIGNED' | 'REJECTED' | undefined,
    cursor: string | undefined,
    limit: number,
  ) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    return this.listOutsideForStaff({
      reviewerVetId: vet.id,
      ...(status === undefined ? {} : { status }),
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    });
  }

  /** Vet: GET one assigned outside Rx with 5-minute signed file URLs. */
  async outsideForVet(staff: Staff, id: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const o = await this.repo.outsideById(id);
    if (o?.reviewerVetId !== vet.id) throw new NotFoundError('Outside prescription');
    const files = o.files as { key: string }[];
    const urls = await this.deps.mediaClient.signRead(files.map((f) => f.key));
    return { ...outsideView(o), files: files.map((f) => ({ ...f, url: urls[f.key] ?? null })) };
  }

  /**
   * Vet: POST /outside-prescriptions/{id}/countersign {draft} → a normal Rx (source
   * OUTSIDE_COUNTERSIGNED) issued at once, in the reviewer's name.
   */
  async countersign(
    staff: Staff,
    id: string,
    input: Omit<DraftInput, 'farmId'> & { acknowledgements?: WarningAck[] },
  ) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const o = await this.repo.outsideById(id);
    if (o?.reviewerVetId !== vet.id) throw new NotFoundError('Outside prescription');
    if (o.status !== 'UNDER_REVIEW')
      throw conflict(
        'INVALID_TRANSITION',
        `A ${o.status} outside prescription cannot be countersigned`,
      );
    if (vet.userId === o.farmerUserId)
      throw conflict('SOD_VIOLATION', 'The reviewer cannot be the uploader');
    const draft = await this.createDraft(staff, { ...input, farmId: o.farmId });
    await this.deps.runInTransaction(async (tx) => {
      await this.repo.update(
        tx,
        draft.rxId,
        { status: 'DRAFT' },
        { source: 'OUTSIDE_COUNTERSIGNED', outsideRxId: id },
      );
    });
    const issued = await this.issue(staff, draft.rxId, input.acknowledgements ?? []);
    await this.deps.runInTransaction(async (tx) => {
      const moved = await this.repo.moveOutside(tx, id, 'UNDER_REVIEW', 'COUNTERSIGNED', {
        rxId: draft.rxId,
        reviewedBy: staff.userId,
        reviewedAt: new Date(),
      });
      if (moved === null) throw conflict('CHANGED', 'The outside prescription changed; reload');
    });
    return { outsideRxId: id, status: 'COUNTERSIGNED', prescription: issued };
  }

  async rejectOutside(staff: Staff, id: string, reason: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const o = await this.repo.outsideById(id);
    if (o?.reviewerVetId !== vet.id) throw new NotFoundError('Outside prescription');
    if (!canMove(OUTSIDE_RX_TRANSITIONS, o.status, 'REJECTED'))
      throw conflict('INVALID_TRANSITION', `A ${o.status} outside prescription cannot be rejected`);
    await this.deps.runInTransaction(async (tx) => {
      const moved = await this.repo.moveOutside(tx, id, o.status, 'REJECTED', {
        rejectReason: reason,
        reviewedBy: staff.userId,
        reviewedAt: new Date(),
      });
      if (moved === null) throw conflict('CHANGED', 'The outside prescription changed; reload');
    });
    return outsideView((await this.repo.outsideById(id)) ?? o);
  }

  /** GET /vet/doctor/prescriptions/{id}: own draft or issued Rx with warnings. */
  async getForVet(staff: Staff, id: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    await this.ownRx(vet.id, id);
    return this.vetDetail(id);
  }

  /** Admin: overridden warnings (newest first). */
  async warnings(q: {
    type?: 'DUPLICATE_THERAPY' | 'INTERACTION' | 'OFF_LABEL';
    cursor?: string;
    limit: number;
  }) {
    const rows = await this.repo.warnings({
      ...(q.type === undefined ? {} : { type: q.type }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    return page(
      rows.map((w) => ({
        warningId: w.id,
        rxId: w.rxId,
        lineNo: w.lineNo,
        type: w.type,
        message: w.message,
        relatedRxId: w.relatedRxId,
        overrideReason: w.overrideReason,
        decidedAt: w.decidedAt?.toISOString() ?? null,
      })),
      q.limit,
      (w) => w.warningId,
    );
  }

  /** Reports: issued Rx per vet. */
  issuedIds(from: Date, to: Date): Promise<string[]> {
    return this.repo.issuedIds(from, to);
  }

  consultsWithRx(consultIds: readonly string[]): Promise<number> {
    return this.repo.consultsWithRx(consultIds);
  }

  async issuedByVet(from: Date, to: Date): Promise<Map<string, number>> {
    return new Map((await this.repo.issuedByVet(from, to)).map((r) => [r.vetId, r._count._all]));
  }

  /** Reports: antimicrobial use by molecule (Rx count, farms, prescribed quantity per unit). */
  async antimicrobialUse(from: Date, to: Date, vetIds?: readonly string[]) {
    const { rx, items } = await this.repo.antimicrobialIssued(from, to, vetIds);
    const farmOf = new Map(rx.map((r) => [r.id, r.farmId]));
    const by = new Map<
      string,
      { rxIds: Set<string>; farms: Set<string>; qty: Map<string, number> }
    >();
    for (const i of items)
      for (const m of i.molecules.length > 0 ? i.molecules : [i.productName.toLowerCase()]) {
        const e = by.get(m) ?? {
          rxIds: new Set<string>(),
          farms: new Set<string>(),
          qty: new Map<string, number>(),
        };
        e.rxIds.add(i.rxId);
        e.farms.add(farmOf.get(i.rxId) ?? '');
        e.qty.set(i.packUnit, (e.qty.get(i.packUnit) ?? 0) + Number(i.prescribedQty));
        by.set(m, e);
      }
    return {
      totalRx: rx.length,
      farms: new Set(rx.map((r) => r.farmId)).size,
      molecules: [...by.entries()]
        .map(([molecule, e]) => ({
          molecule,
          rxCount: e.rxIds.size,
          farms: e.farms.size,
          quantity: [...e.qty.entries()].map(([unit, q]) => ({ unit, qty: q.toFixed(3) })),
        }))
        .sort((a, b) => b.rxCount - a.rxCount || a.molecule.localeCompare(b.molecule)),
    };
  }

  /** Prescriptions list: net dispensed per line + auto-repeat progress per Rx. */
  async listProgress(rxIds: string[], itemIds: string[]) {
    const [dispensed, repeats] = await Promise.all([
      this.deps.dispensingService.netByItem(itemIds),
      this.deps.repeatsService.progressFor(rxIds),
    ]);
    return { dispensed, repeats };
  }

  /** Dispensed base quantity per Rx line of these Rx (list cards; summary "0 of 2"). */
  async dispensedFor(rxIds: readonly string[]) {
    const items = await this.repo.itemsOf(rxIds);
    return this.deps.dispensingService.netByItem(items.map((i) => i.id));
  }

  // ── for other features (through index.ts) ──

  /** A context rxId must be an issued Rx of the guarded farm (#54); else 404. */
  async requireOfFarm(rxId: string, farmId: string): Promise<void> {
    const rx = await this.repo.byId(rxId);
    if (rx?.farmId !== farmId || rx.status === 'DRAFT') throw new NotFoundError('Prescription');
  }

  /** Summary next steps: the issued Rx of a consultation. */
  async forConsultation(consultationId: string) {
    const rows = await this.repo.forConsultation(consultationId);
    const items = await this.repo.itemsOf(rows.map((r) => r.id));
    const net = await this.deps.dispensingService.netByItem(items.map((i) => i.id));
    return rows.map((r) => {
      const its = items.filter((i) => i.rxId === r.id);
      const done = its.filter((i) => (net.get(i.id) ?? 0) + 1e-9 >= Number(i.prescribedQty)).length;
      return {
        rxId: r.id,
        rxNo: r.rxNo,
        status: r.status,
        dispensedText: `${String(done)} of ${String(its.length)}`,
      };
    });
  }

  /** Workspace / patient record: the latest issued Rx of a farm. */
  async forFarmCards(farmId: string, take: number) {
    const rows = await this.repo.listForFarm({ farmId, take });
    const items = await this.repo.itemsOf(rows.map((r) => r.id));
    return rows.map((r) => ({
      rxId: r.id,
      rxNo: r.rxNo,
      status: r.status,
      issuedAt: r.issuedAt?.toISOString() ?? null,
      validTill: r.validTill === null ? null : ymd(r.validTill),
      diagnosis: r.provisionalDiagnosis,
      isAntimicrobial: r.isAntimicrobial,
      itemNames: items.filter((i) => i.rxId === r.id).map((i) => i.productName),
    }));
  }

  /** Home: prescriptions in force of a farm. */
  activeCount(farmId: string): Promise<number> {
    return this.repo.countLive(farmId, toDate(todayIst()));
  }

  /** Latest Rx number of a consultation (home "recent consult"). */
  async rxNoOf(consultationId: string): Promise<string | null> {
    return (await this.repo.forConsultation(consultationId)).at(-1)?.rxNo ?? null;
  }

  // ── jobs ──

  /**
   * Hourly: in-force Rx past their validity → EXPIRED, skipping any Rx with an open reservation
   * (the next run expires it once that checkout settles, #27).
   */
  async expireDue(): Promise<{ expired: number; skipped: number }> {
    const due = (await this.repo.dueForExpiry(toDate(todayIst()))).map((r) => r.id);
    const busy = await this.deps.dispensingService.rxWithReservations(due);
    const ids = due.filter((id) => !busy.has(id));
    return { expired: await this.repo.expire(ids), skipped: busy.size };
  }

  // ── for dispensing (through index.ts) ──

  /** Rx lines + their Rx under FOR UPDATE (id order). */
  async lockItems(tx: Tx, itemIds: readonly string[]) {
    const items = await this.repo.lockItems(tx, itemIds);
    const rx = new Map<string, RxRow>();
    for (const id of new Set(items.map((i) => i.rxId))) {
      const row = await this.repo.byId(id, tx);
      if (row !== null) rx.set(id, row);
    }
    return { items, rx };
  }

  /**
   * After a commit / reversal: ACTIVE ⇄ PARTLY_DISPENSED ⇄ FULLY_DISPENSED from the net dispensed
   * quantity per line (a repeat Rx counts all cycles). Terminal Rx keep their status.
   */
  async syncDispenseStatus(
    tx: Tx,
    rxId: string,
    netByItem: ReadonlyMap<string, number>,
  ): Promise<void> {
    const rx = await this.repo.lockById(tx, rxId);
    if (rx === null || !LIVE_RX.includes(rx.status)) return;
    const items = await this.repo.itemsOf([rxId], tx);
    const cycles =
      rx.repeatConfig === null ? 1 : (rx.repeatConfig as { totalCycles: number }).totalCycles;
    const full = items.every(
      (i) => (netByItem.get(i.id) ?? 0) + 1e-9 >= Number(i.prescribedQty) * cycles,
    );
    const any = items.some((i) => (netByItem.get(i.id) ?? 0) > 1e-9);
    const to: RxStatus = full ? 'FULLY_DISPENSED' : any ? 'PARTLY_DISPENSED' : 'ACTIVE';
    if (to === rx.status) return;
    await this.repo.update(tx, rxId, { status: rx.status }, { status: to, prevStatus: rx.status });
  }

  /** Add-to-cart: the farmer's issued Rx with its lines (farm guarded; 404 otherwise). */
  async forFarmer(farmer: Farmer, rxId: string) {
    const rx = await this.repo.byId(rxId);
    if (rx === null || rx.status === 'DRAFT') throw new NotFoundError('Prescription');
    try {
      await this.deps.farmAccess.require(farmer.userId, rx.farmId, 'write');
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError('Prescription');
      throw err;
    }
    const [items, flocks] = await Promise.all([
      this.repo.itemsOf([rxId]),
      this.repo.flocksOf([rxId]),
    ]);
    return { rx, items, flocks };
  }

  /** The Rx rows of these ids (dispensing views, reminders). */
  /**
   * D-81 vet app: a vet's prescriptions (drafts included, newest first) with items, flocks and
   * outcomes, or the given ids of this vet only.
   */
  async appBundle(
    vetId: string,
    q: { take: number; ids?: readonly string[]; status?: 'DRAFT'; farmId?: string },
  ) {
    const rows =
      q.ids === undefined
        ? await this.repo.appList({
            vetId,
            take: q.take,
            ...(q.status === undefined ? {} : { status: q.status }),
            ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
          })
        : (await this.repo.byIds(q.ids)).filter((r) => r.vetId === vetId);
    const ids = rows.map((r) => r.id);
    if (ids.length === 0) return { rows, items: [], flocks: [], outcomes: [] };
    const [items, flocks, outcomes] = await Promise.all([
      this.repo.itemsOf(ids),
      this.repo.flocksOf(ids),
      this.repo.outcomesOf(ids),
    ]);
    return { rows, items, flocks, outcomes };
  }

  /** D-81 vet app analytics: a vet's prescriptions issued from `from` (drafts never count). */
  async issuedOfVet(vetId: string, from: Date) {
    return await this.repo.issuedOfVet(vetId, from);
  }

  async rxById(id: string, tx?: Tx): Promise<RxRow | null> {
    return this.repo.byId(id, tx);
  }

  rxNos(ids: readonly string[]): Promise<Map<string, string | null>> {
    return this.repo.rxNos(ids);
  }

  async itemsOfRx(rxIds: readonly string[]): Promise<ItemRow[]> {
    return this.repo.itemsOf(rxIds);
  }

  async flocksOfRx(rxIds: readonly string[]): Promise<RxFlockRow[]> {
    return this.repo.flocksOf(rxIds);
  }

  /** Withdrawal "share safe dates": a SAFE_DATES link of a farm (scope = the courses shared). */
  async createSafeDatesLink(
    farmId: string,
    courseIds: readonly string[],
    userId: string,
    days: number,
  ) {
    const token = await this.repo.createToken({
      kind: 'SAFE_DATES',
      targetId: farmId,
      scope: { courseIds: [...courseIds] },
      createdBy: userId,
      expiresAt: new Date(Date.now() + days * 86_400_000),
    });
    return {
      url: `${this.deps.config.PUBLIC_BASE_URL}/v1/vet/public/safe-dates/${this.deps.rxSigner.token(token.id)}`,
      expiresAt: token.expiresAt,
    };
  }

  /** The courses of a live SAFE_DATES link, or null (bad, expired or revoked). */
  async resolveSafeDatesLink(
    token: string,
  ): Promise<{ farmId: string; courseIds: string[] } | null> {
    const id = this.deps.rxSigner.tokenId(token);
    const row = id === null ? null : await this.repo.tokenById(id);
    if (
      row?.kind !== 'SAFE_DATES' ||
      row.revokedAt !== null ||
      row.expiresAt.getTime() < Date.now()
    )
      return null;
    return {
      farmId: row.targetId,
      courseIds: (row.scope as { courseIds?: string[] } | null)?.courseIds ?? [],
    };
  }

  // ── reminders (job) ──

  /** Unbought ACTIVE Rx at 6 h / 24 h / 48 h → one reminder event per stage. */
  async unboughtReminders(now = new Date()): Promise<{ reminded: number }> {
    const rows = await this.repo.activeIssuedBetween(
      new Date(now.getTime() - 72 * 3_600_000),
      new Date(now.getTime() - 6 * 3_600_000),
    );
    const totals = await this.deps.dispensingService.anyDispensed(rows.map((r) => r.id));
    let reminded = 0;
    for (const r of rows) {
      if (totals.has(r.id) || r.issuedAt === null) continue;
      const hours = (now.getTime() - r.issuedAt.getTime()) / 3_600_000;
      const stage = hours >= 48 ? 3 : hours >= 24 ? 2 : 1;
      if (r.reminderStage >= stage || !(await this.repo.claimReminder(r.id, stage))) continue;
      await this.deps.runInTransaction((tx) =>
        emitVetEvent(
          tx,
          VET_EVENTS.rxReminder,
          { rxId: r.id, rxNo: r.rxNo ?? '', farmId: r.farmId, farmerUserId: r.farmerUserId, stage },
          `rx:${r.id}`,
        ),
      );
      reminded += 1;
    }
    return { reminded };
  }

  /** Nudges: ACTIVE Rx of a farm issued ≥ 6 h ago (the caller drops bought ones). */
  async unboughtCandidates(farmId: string, now = new Date()) {
    return await this.repo.activeIssuedBetween(
      new Date(now.getTime() - 30 * 86_400_000),
      new Date(now.getTime() - 6 * 3_600_000),
      farmId,
    );
  }

  // ── shared steps ──

  private async ownRx(vetId: string, id: string): Promise<RxRow> {
    const rx = await this.repo.byId(id);
    if (rx?.vetId !== vetId) throw new NotFoundError('Prescription');
    return rx;
  }

  private async vetDetail(id: string) {
    const rx = await this.repo.byId(id);
    if (rx === null) throw new NotFoundError('Prescription');
    const [items, flocks, warnings] = await Promise.all([
      this.repo.itemsOf([id]),
      this.repo.flocksOf([id]),
      this.repo.warningsOf(id),
    ]);
    return {
      rxId: rx.id,
      rxNo: rx.rxNo,
      status: rx.status,
      farmId: rx.farmId,
      consultationId: rx.consultationId,
      source: rx.source,
      provisionalDiagnosis: rx.provisionalDiagnosis,
      isAntimicrobial: rx.isAntimicrobial,
      notes: rx.notes,
      validDays: rx.validDays,
      issuedAt: rx.issuedAt?.toISOString() ?? null,
      validTill: rx.validTill === null ? null : ymd(rx.validTill),
      signature: rx.signatureHash === null ? null : { kid: rx.signKid, hash: rx.signatureHash },
      repeat: rx.repeatConfig,
      supersedesId: rx.supersedesId,
      supersededById: rx.supersededById,
      flocks: flocks.map(flockOut),
      items: items.map(itemOut),
      warnings: warnings.map((w) => ({
        type: w.type,
        status: w.status,
        lineNo: w.lineNo,
        message: w.message,
        relatedRxId: w.relatedRxId,
        overrideReason: w.overrideReason,
      })),
      version: rx.version,
    };
  }

  private async requireSupersedable(vetId: string, id: string, farmId: string) {
    const old = await this.repo.byId(id);
    if (old?.vetId !== vetId || old.farmId !== farmId) throw new NotFoundError('Prescription');
    if (!LIVE_RX.includes(old.status))
      throw conflict('NOT_IN_FORCE', `A ${old.status} prescription cannot be superseded`);
  }

  private async checkTemplateVariants(input: Pick<TemplateInput, 'items'>) {
    const facts = await this.deps.productClient.clinical(input.items.map((i) => i.variantId));
    input.items.forEach((i, n) => {
      if (facts.get(i.variantId)?.isActive !== true)
        throw invalid(`body.items.${String(n)}.variantId`, 'is not an active product variant');
    });
  }

  /** Warnings against the Rx in force now (issue re-checks them; the draft may be old). */
  private async currentWarnings(
    rxId: string,
    items: ItemRow[],
    flocks: RxFlockRow[],
    supersedesId: string | null,
  ) {
    const s = await this.deps.settingsService.snapshot();
    const facts = await this.deps.productClient.clinical(items.map((i) => i.variantId));
    const live = await this.repo.liveOnFlocks(
      flocks.map((f) => f.flockId),
      [rxId, ...(supersedesId === null ? [] : [supersedesId])],
      toDate(todayIst()),
    );
    return warningsFor({
      lines: items.flatMap((i) => {
        const product = facts.get(i.variantId);
        return product === undefined
          ? []
          : [
              {
                lineNo: i.lineNo,
                molecules: i.molecules,
                route: i.route,
                product,
                birdTypes: [...new Set(flocks.map((f) => f.birdType))],
              },
            ];
      }),
      liveRx: live,
      interactions: s.rxInteractions,
      speciesFor: s.speciesForBirdType,
    });
  }

  /**
   * Validates and computes a draft: the vet may treat the farm (own consult of it, or a consult in
   * the patient window), flocks are ACTIVE flocks of the farm, products are active variants, every
   * quantity and withdrawal follows the rules, warnings are listed. Problems → one 422.
   */
  private async prepare(vet: VetRow, input: DraftInput, selfId: string | null) {
    if (input.items.length === 0 || input.items.length > MAX_LINES)
      throw invalid('body.items', `needs 1–${String(MAX_LINES)} lines`);
    if (input.consultationId === undefined)
      await this.deps.clinicalService.requirePatient(vet.id, input.farmId);
    else {
      const c = await this.deps.consultationsService.ownForVetUser(
        vet.userId ?? '',
        input.consultationId,
      );
      if (c.farmId !== input.farmId)
        throw invalid('body.consultationId', 'is a consultation of another farm');
    }
    const problems: { path: string; message: string }[] = [];
    const flocks: PreparedFlock[] = [];
    let avgWeight: number | null = null;
    for (const [i, f] of input.flocks.entries()) {
      const view = await this.deps.flocksService.viewFor(f.flockId);
      if (view?.farmId !== input.farmId || view.status !== 'ACTIVE') {
        problems.push({
          path: `body.flocks.${String(i)}.flockId`,
          message: 'is not an active flock of this farm',
        });
        continue;
      }
      const affected = f.affectedCount ?? view.currentCount;
      if (affected < 1 || affected > view.currentCount)
        problems.push({
          path: `body.flocks.${String(i)}.affectedCount`,
          message: `must be 1–${String(view.currentCount)}`,
        });
      avgWeight ??= view.avgWeightKg === null ? null : Number(view.avgWeightKg);
      flocks.push({
        shedId: view.shedId,
        flockId: view.id,
        shedName: view.shedName,
        birdType: view.birdType,
        ageDays: view.ageDays,
        strengthSnapshot: view.currentCount,
        affectedCount: affected,
      });
    }
    if (new Set(input.flocks.map((f) => f.flockId)).size !== input.flocks.length)
      problems.push({ path: 'body.flocks', message: 'lists a flock twice' });
    const treatedBirds = flocks.reduce((sum, f) => sum + f.affectedCount, 0);
    const [facts, s] = await Promise.all([
      this.deps.productClient.clinical(input.items.map((i) => i.variantId)),
      this.deps.settingsService.snapshot(),
    ]);
    const antimicrobial = new Set(s.antimicrobialMolecules.map(moleculeOf));
    const lines: PreparedLine[] = [];
    for (const [i, item] of input.items.entries()) {
      const path = `body.items.${String(i)}`;
      const product = facts.get(item.variantId);
      if (product?.isActive !== true) {
        problems.push({ path: `${path}.variantId`, message: 'is not an active product variant' });
        continue;
      }
      const egg = withdrawalOf(product.withdrawalEggDays, item.withdrawalEggDays);
      const meat = withdrawalOf(product.withdrawalMeatDays, item.withdrawalMeatDays);
      if (!egg.ok) problems.push({ path: `${path}.withdrawalEggDays`, message: egg.message });
      if (!meat.ok) problems.push({ path: `${path}.withdrawalMeatDays`, message: meat.message });
      const weight = item.avgWeightKg === undefined ? avgWeight : Number(item.avgWeightKg);
      const q = computeQuantity({
        doseUnit: item.doseUnit,
        dose: Number(item.dose),
        frequency: item.frequency,
        durationDays: item.durationDays,
        treatedBirds,
        avgWeightKg: weight,
        waterLitresPerDay:
          item.waterLitresPerDay === undefined ? null : Number(item.waterLitresPerDay),
        feedKgPerDay: item.feedKgPerDay === undefined ? null : Number(item.feedKgPerDay),
        product,
      });
      let qty: string | null = q.ok ? q.qty : null;
      let formula = q.ok ? q.formula : '';
      if (item.quantityOverride !== undefined) {
        if ((item.overrideReason ?? '').trim().length < 5)
          problems.push({
            path: `${path}.overrideReason`,
            message: 'is needed (≥ 5 characters) with quantityOverride',
          });
        qty = Number(item.quantityOverride).toFixed(3);
        formula = `Stated by the vet: ${qty} ${product.packUnit.toLowerCase()}${q.ok ? ` (formula: ${q.qty})` : ''}`;
      } else if (!q.ok) problems.push({ path: `${path}.${q.field}`, message: q.message });
      const molecules = product.ingredients.map((g) => moleculeOf(g.name)).filter((m) => m !== '');
      if (qty === null || !egg.ok || !meat.ok) continue;
      lines.push({
        lineNo: i + 1,
        product,
        row: {
          lineNo: i + 1,
          variantId: product.variantId,
          productId: product.productId,
          productName:
            `${product.productName}${product.variantName === '' ? '' : ` ${product.variantName}`}`.slice(
              0,
              200,
            ),
          manufacturerName: product.manufacturerName,
          activeText:
            product.ingredients
              .map(
                (g) =>
                  `${g.name} ${g.strength}${g.unit.toLowerCase()}${g.perUnit === null ? '' : `/${g.perQuantity ?? '1'}${g.perUnit.toLowerCase()}`}`,
              )
              .join(' · ')
              .slice(0, 300) ||
            (product.genericName ?? product.productName),
          molecules,
          imageUrl: product.imageUrl,
          packSize: product.packSize,
          packUnit: product.packUnit,
          isAntimicrobial: product.isAntimicrobial || molecules.some((m) => antimicrobial.has(m)),
          dose: Number(item.dose).toFixed(3),
          doseUnit: item.doseUnit,
          route: item.route,
          frequency: item.frequency,
          timesPerDay: timesPerDayOf(item.frequency),
          durationDays: item.durationDays,
          calcInputs: {
            treatedBirds,
            avgWeightKg: weight,
            waterLitresPerDay: item.waterLitresPerDay ?? null,
            feedKgPerDay: item.feedKgPerDay ?? null,
            ...(q.ok ? q.calc : {}),
          },
          formulaText: formula.slice(0, 500),
          prescribedQty: qty,
          labelEggDays: product.withdrawalEggDays,
          labelMeatDays: product.withdrawalMeatDays,
          withdrawalEggDays: egg.days,
          withdrawalMeatDays: meat.days,
          overrideReason: item.overrideReason ?? null,
          instructions: item.instructions ?? null,
        },
      });
    }
    if (problems.length > 0) throw new ValidationError(problems);
    const live = await this.repo.liveOnFlocks(
      flocks.map((f) => f.flockId),
      [
        ...(selfId === null ? [] : [selfId]),
        ...(input.supersedesId === undefined ? [] : [input.supersedesId]),
      ],
      toDate(todayIst()),
    );
    const warnings: WarningOut[] = warningsFor({
      lines: lines.map((l) => ({
        lineNo: l.lineNo,
        molecules: l.row.molecules as string[],
        route: l.row.route,
        product: l.product,
        birdTypes: [...new Set(flocks.map((f) => f.birdType))],
      })),
      liveRx: live,
      interactions: s.rxInteractions,
      speciesFor: s.speciesForBirdType,
    });
    return {
      flocks,
      treatedBirds,
      lines,
      warnings,
      isAntimicrobial: input.isAntimicrobial === true || lines.some((l) => l.row.isAntimicrobial),
    };
  }
}

const templateRows = (input: TemplateInput) =>
  input.items.map((i, n) => ({
    lineNo: n + 1,
    variantId: i.variantId,
    dose: Number(i.dose).toFixed(3),
    doseUnit: i.doseUnit,
    route: i.route,
    frequency: i.frequency,
    durationDays: i.durationDays,
    withdrawalEggDays: i.withdrawalEggDays ?? null,
    withdrawalMeatDays: i.withdrawalMeatDays ?? null,
    instructions: i.instructions ?? null,
  }));

export const flockOut = (f: RxFlockRow) => ({
  flockId: f.flockId,
  shedId: f.shedId,
  shedName: f.shedName,
  birdType: f.birdType,
  ageDays: f.ageDays,
  strength: f.strengthSnapshot,
  affected: f.affectedCount,
});

export const itemOut = (i: ItemRow) => ({
  lineNo: i.lineNo,
  variantId: i.variantId,
  productId: i.productId,
  name: i.productName,
  manufacturer: i.manufacturerName,
  activeText: i.activeText,
  imageUrl: i.imageUrl,
  pack: { size: i.packSize.toFixed(3), unit: i.packUnit },
  isAntimicrobial: i.isAntimicrobial,
  dose: i.dose.toFixed(3),
  doseUnit: i.doseUnit,
  route: i.route,
  frequency: i.frequency,
  timesPerDay: i.timesPerDay,
  durationDays: i.durationDays,
  quantity: i.prescribedQty.toFixed(3),
  formula: { text: i.formulaText, inputs: i.calcInputs },
  withdrawal: { eggDays: i.withdrawalEggDays, meatDays: i.withdrawalMeatDays },
  overrideReason: i.overrideReason,
  instructions: i.instructions,
});

const outsideView = (
  o: NonNullable<Awaited<ReturnType<PrescriptionsRepository['outsideById']>>>,
) => ({
  outsideRxId: o.id,
  farmId: o.farmId,
  flockId: o.flockId,
  status: o.status,
  note: o.note,
  files: (o.files as { kind: string; mime: string; size: number; fileName: string | null }[]).map(
    (f) => ({
      kind: f.kind,
      mime: f.mime,
      size: f.size,
      fileName: f.fileName,
    }),
  ),
  reviewerVetId: o.reviewerVetId,
  rxId: o.rxId,
  rejectReason: o.rejectReason,
  reviewedAt: o.reviewedAt?.toISOString() ?? null,
  createdAt: o.createdAt.toISOString(),
});

const page = <T>(rows: T[], limit: number, idOf: (r: T) => string) => {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor: rows.length > limit && last !== undefined ? idOf(last) : null,
    limit,
  };
};
