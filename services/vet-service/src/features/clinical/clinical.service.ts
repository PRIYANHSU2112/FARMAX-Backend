import { NotFoundError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import type { RunInTransaction, Tx } from '@farmx/database';
import { VET_EVENTS } from '@farmx/infra/events';

import { emitVetEvent } from '../../adapters/events.js';
import type { FarmClient } from '../../adapters/farm-client.js';
import { createPdf } from '../../adapters/pdf.js';
import { canMove } from '../../adapters/transitions.js';
import type { Farmer, Staff } from '../../middleware/guards.js';
import { conflict, invalid, toDate, versionConflict, ymd } from '../../middleware/http.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { FlocksService } from '../flocks/index.js';
import type { PrescriptionsService } from '../prescriptions/index.js';
import type { ReviewsService } from '../reviews/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { ClinicalRepository, FollowUpRow, NoteRow } from './clinical.repository.js';
import {
  FOLLOW_UP_TRANSITIONS,
  type FollowUpInput,
  type FollowUpStatus,
  type NotesInput,
  type FollowUpListQuery,
} from './clinical.types.js';

const HOUR = 3_600_000;
/** Notes reminders: 12 h, 20 h, then overdue at 24 h after the session ended. */
const STAGES = [
  { stage: 1, afterHours: 12, overdue: false },
  { stage: 2, afterHours: 20, overdue: false },
  { stage: 3, afterHours: 24, overdue: true },
] as const;
const NOTES_EDITABLE: readonly string[] = ['IN_PROGRESS', 'COMPLETED'];

const followUpView = (f: FollowUpRow, vetName: string | null) => ({
  followUpId: f.id,
  type: f.type,
  status: f.status,
  dueDate: f.dueDate === null ? null : ymd(f.dueDate),
  condition: f.condition,
  note: f.note,
  labTestName: f.labTestName,
  vetName,
});

const noteView = (n: NoteRow | null) =>
  n === null
    ? null
    : {
        history: n.history,
        observations: n.observations,
        provisionalDiagnosis: n.provisionalDiagnosis,
        differentials: n.differentials,
        advice: n.advice,
        finalizedAt: n.finalizedAt?.toISOString() ?? null,
        version: n.version,
      };

/**
 * Clinical (D-63 phase 5): consultation notes (editable until the vet finalizes; then immutable —
 * changes are addenda), follow-ups, the farmer's consultation summary (C-22c, notes shown only
 * once FINAL: "Summary pending" before) + PDF, the doctor workspace and patient records (a vet sees
 * a farm only through a consult in the last `patientWindowDays`).
 */
export class ClinicalService {
  constructor(
    private readonly deps: {
      clinicalRepository: ClinicalRepository;
      runInTransaction: RunInTransaction;
      consultationsService: ConsultationsService;
      prescriptionsService: PrescriptionsService;
      vetsService: VetsService;
      reviewsService: ReviewsService;
      flocksService: FlocksService;
      farmClient: FarmClient;
      settingsService: SettingsService;
      logger: Logger;
    },
  ) {}

  private get repo() {
    return this.deps.clinicalRepository;
  }

  // ── admin ──

  /** GET /admin/vet/follow-ups: follow-ups of the vets the caller covers. */
  async adminFollowUps(staff: Staff, q: FollowUpListQuery) {
    let vetIds = await this.deps.vetsService.scopedVetIds(staff, 'vets.view');
    if (q.vetId !== undefined)
      vetIds = vetIds === undefined || vetIds.includes(q.vetId) ? [q.vetId] : [];
    if (vetIds?.length === 0) return { items: [], nextCursor: null, limit: q.limit };
    const rows = await this.deps.clinicalRepository.adminFollowUps({
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.type === undefined ? {} : { type: q.type }),
      ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
      ...(vetIds === undefined ? {} : { vetIds }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    const page = rows.slice(0, q.limit);
    const [vets, consultNos] = await Promise.all([
      this.deps.vetsService.briefs(page.map((f) => f.vetId)),
      this.deps.consultationsService.consultNos(page.map((f) => f.consultationId)),
    ]);
    return {
      items: page.map((f) => ({
        id: f.id,
        consultationId: f.consultationId,
        consultNo: consultNos.get(f.consultationId) ?? null,
        farmId: f.farmId,
        vetId: f.vetId,
        vetName: vets.get(f.vetId)?.name ?? null,
        type: f.type,
        status: f.status,
        dueDate: f.dueDate === null ? null : ymd(f.dueDate),
        condition: f.condition,
        note: f.note,
        labTestName: f.labTestName,
        decidedAt: f.decidedAt?.toISOString() ?? null,
        version: f.version,
        createdAt: f.createdAt.toISOString(),
      })),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  // ── doctor: notes ──

  /** PUT …/notes (If-Match: 0 creates). Only while IN_PROGRESS / COMPLETED and not finalized. */
  async putNotes(staff: Staff, consultationId: string, ifMatch: number, input: NotesInput) {
    const c = await this.deps.consultationsService.ownForVetUser(staff.userId, consultationId);
    if (!NOTES_EDITABLE.includes(c.status) || c.vetId === null)
      throw conflict('NOTES_LOCKED', `Notes of a ${c.status} consultation cannot be written`);
    const vetId = c.vetId;
    const data = {
      ...(input.history === undefined ? {} : { history: input.history }),
      ...(input.observations === undefined ? {} : { observations: input.observations }),
      ...(input.provisionalDiagnosis === undefined
        ? {}
        : { provisionalDiagnosis: input.provisionalDiagnosis }),
      ...(input.differentials === undefined ? {} : { differentials: input.differentials }),
      ...(input.advice === undefined ? {} : { advice: input.advice }),
    };
    await this.deps.runInTransaction(async (tx) => {
      const current = await this.repo.note(consultationId, tx);
      if (current === null) {
        if (ifMatch !== 0) throw versionConflict(null);
        await this.repo.createNote(tx, { consultationId, vetId, ...data, version: 1 });
        return;
      }
      if (current.finalizedAt !== null)
        throw conflict('NOTES_FINALIZED', 'The notes are final; add an addendum instead');
      if ((await this.repo.updateNote(tx, current.id, ifMatch, data)) === null)
        throw versionConflict(current.version);
    });
    return this.notesOf(staff, consultationId);
  }

  async notesOf(staff: Staff, consultationId: string) {
    await this.deps.consultationsService.ownForVetUser(staff.userId, consultationId);
    const n = await this.repo.note(consultationId);
    return {
      consultationId,
      notes: noteView(n),
      addenda:
        n === null
          ? []
          : (await this.repo.addenda(n.id)).map((a) => ({
              ...a,
              createdAt: a.createdAt.toISOString(),
            })),
    };
  }

  /** POST …/notes/finalize: COMPLETED + a provisional diagnosis → immutable. */
  async finalize(staff: Staff, consultationId: string) {
    const c = await this.deps.consultationsService.ownForVetUser(staff.userId, consultationId);
    if (c.status !== 'COMPLETED')
      throw conflict('NOT_COMPLETED', 'Complete the consultation before finalizing the notes');
    await this.deps.runInTransaction(async (tx) => {
      const n = await this.repo.note(consultationId, tx);
      if (n === null || (n.provisionalDiagnosis ?? '').trim() === '')
        throw invalid('notes.provisionalDiagnosis', 'is needed before finalizing');
      if (!(await this.repo.finalize(tx, n.id)))
        throw conflict('NOTES_FINALIZED', 'The notes are already final');
    });
    return this.notesOf(staff, consultationId);
  }

  /** POST …/notes/addenda: later changes to final notes (append-only). */
  async addAddendum(staff: Staff, consultationId: string, text: string) {
    const c = await this.deps.consultationsService.ownForVetUser(staff.userId, consultationId);
    await this.deps.runInTransaction(async (tx) => {
      const n = await this.repo.note(consultationId, tx);
      if (n?.finalizedAt == null)
        throw conflict('NOTES_NOT_FINAL', 'Edit the notes directly until they are final');
      await this.repo.addAddendum(tx, {
        noteId: n.id,
        consultationId,
        vetId: c.vetId ?? n.vetId,
        text,
      });
    });
    return this.notesOf(staff, consultationId);
  }

  // ── doctor: follow-ups ──

  /** Follow-ups planned at completion (in the completing transaction). */
  async addFollowUpsInTx(
    tx: Tx,
    c: { id: string; farmId: string; vetId: string },
    inputs: readonly FollowUpInput[],
  ): Promise<void> {
    inputs.forEach((f, i) => {
      if (f.type === 'LAB' && (f.labTestName ?? '').trim() === '')
        throw invalid(`body.followUps.${String(i)}.labTestName`, 'is needed for a LAB follow-up');
    });
    await this.repo.createFollowUps(
      tx,
      inputs.map((f) => ({
        consultationId: c.id,
        farmId: c.farmId,
        vetId: c.vetId,
        type: f.type,
        status: f.status,
        dueDate: f.dueDate === undefined ? null : toDate(f.dueDate),
        condition: f.condition ?? null,
        note: f.note ?? null,
        labTestName: f.labTestName ?? null,
      })),
    );
  }

  async addFollowUp(staff: Staff, consultationId: string, input: FollowUpInput) {
    const c = await this.deps.consultationsService.ownForVetUser(staff.userId, consultationId);
    if (c.vetId === null || !['IN_PROGRESS', 'COMPLETED'].includes(c.status))
      throw conflict('NOT_ALLOWED', `A ${c.status} consultation cannot get follow-ups`);
    const vetId = c.vetId;
    await this.deps.runInTransaction((tx) =>
      this.addFollowUpsInTx(tx, { id: c.id, farmId: c.farmId, vetId }, [input]),
    );
    return (await this.followUpsOf([consultationId]))[consultationId] ?? [];
  }

  /** POST /vet/doctor/follow-ups/{id}/status {to, note?}. */
  async moveFollowUp(staff: Staff, id: string, to: FollowUpStatus, note: string | undefined) {
    const f = await this.repo.followUpById(id);
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    if (f?.vetId !== vet.id) throw new NotFoundError('Follow-up');
    if (!canMove(FOLLOW_UP_TRANSITIONS, f.status, to))
      throw conflict('INVALID_TRANSITION', `A ${f.status} follow-up cannot become ${to}`);
    const moved = await this.repo.moveFollowUp(id, f.status, to, note ?? null);
    if (moved === null) throw conflict('CHANGED', 'The follow-up changed; reload');
    return followUpView(moved, vet.name);
  }

  // ── farmer: summary (C-22c) ──

  /**
   * GET /consultations/{id}/summary. The vet's notes appear only once FINAL ("Summary pending"
   * before); next steps = prescriptions of the consult, lab / field visit / review follow-ups.
   */
  async summary(farmer: Farmer, consultationId: string) {
    const c = await this.deps.consultationsService.visibleToFarmerUser(
      farmer.userId,
      consultationId,
    );
    const [note, followUps, rx, vets, myRating] = await Promise.all([
      this.repo.note(consultationId),
      this.repo.followUps([consultationId]),
      this.deps.prescriptionsService.forConsultation(consultationId),
      this.deps.vetsService.briefs(c.vetId === null ? [] : [c.vetId]),
      this.deps.reviewsService.ratingOf(consultationId),
    ]);
    const final = note?.finalizedAt != null;
    const vetName = c.vetId === null ? null : (vets.get(c.vetId)?.name ?? null);
    const durationMin =
      c.startedAt === null || c.endedAt === null
        ? null
        : Math.max(1, Math.round((c.endedAt.getTime() - c.startedAt.getTime()) / 60_000));
    return {
      consultationId: c.id,
      consultNo: c.consultNo,
      status: c.status,
      vet: c.vetId === null ? null : { vetId: c.vetId, name: vetName },
      durationMin,
      notesStatus: final ? ('FINAL' as const) : ('PENDING' as const),
      history: final ? note.history : null,
      observations: final ? note.observations : null,
      provisionalDiagnosis: final ? note.provisionalDiagnosis : null,
      differentials: final ? note.differentials : [],
      advice: final ? note.advice : null,
      myRating,
      nextSteps: [
        ...rx.map((r) => ({
          kind: 'RX' as const,
          rxId: r.rxId,
          rxNo: r.rxNo,
          status: r.status,
          dispensed: r.dispensedText,
        })),
        ...followUps.map((f) => ({ kind: f.type, ...followUpView(f, vetName) })),
      ],
    };
  }

  /** GET /consultations/{id}/summary.pdf (only once the notes are final). */
  async summaryPdf(
    farmer: Farmer,
    consultationId: string,
  ): Promise<{ pdf: Buffer; etag: string; fileName: string }> {
    const s = await this.summary(farmer, consultationId);
    if (s.notesStatus !== 'FINAL')
      throw conflict('SUMMARY_PENDING', 'The vet has not finalized the summary yet');
    const b = createPdf(`Consultation ${s.consultNo}`, new Date());
    b.header(
      'Consultation summary',
      s.consultNo,
      `Vet: ${s.vet?.name ?? '—'} · ${s.durationMin === null ? '' : `${String(s.durationMin)} min`}`,
    );
    b.section('History');
    b.paragraph(s.history ?? '—');
    b.section('Observations');
    b.paragraph(s.observations ?? '—');
    b.section('Provisional diagnosis');
    b.paragraph(
      `${s.provisionalDiagnosis ?? '—'}${s.differentials.length > 0 ? `  (differentials: ${s.differentials.join(', ')})` : ''}`,
    );
    b.section('Advice');
    b.paragraph(s.advice ?? '—');
    b.section('Next steps');
    for (const step of s.nextSteps)
      b.paragraph(
        step.kind === 'RX'
          ? `Prescription ${step.rxNo ?? ''} · ${step.status} · dispensed ${step.dispensed}`
          : `${step.kind.replace('_', ' ')} · ${step.status}${step.dueDate === null ? '' : ` · ${step.dueDate}`}${step.condition === null ? '' : ` · ${step.condition}`}`,
      );
    b.footer(
      'Advisory summary of a FarmX Vet consultation. Medicines only as per the signed prescription.',
    );
    b.doc.end();
    return { pdf: await b.done, etag: `"sum-${s.consultationId}"`, fileName: `${s.consultNo}.pdf` };
  }

  // ── doctor: workspace + patients ──

  /**
   * GET /vet/doctor/consultations/{id}/workspace: farm, flock + 14-day trend, consult history,
   * prescriptions of the farm, labs (phase 7), attachments, the vet's notes / follow-ups.
   * Purchases only with the farmer's consent (the order history source is Future → null).
   */
  async workspace(staff: Staff, consultationId: string) {
    const c = await this.deps.consultationsService.ownForVetUser(staff.userId, consultationId);
    const consult = await this.deps.consultationsService.doctorGet(staff, consultationId);
    const [farm, flock, trend, history, rx, notes, followUps] = await Promise.all([
      this.deps.farmClient.view(c.farmId),
      c.flockId === null ? null : this.deps.flocksService.viewFor(c.flockId),
      c.flockId === null ? null : this.deps.flocksService.trendFor(c.flockId, 14),
      this.deps.consultationsService.historyOfFarm(c.farmId, 10),
      this.deps.prescriptionsService.forFarmCards(c.farmId, 10),
      this.notesOf(staff, consultationId),
      this.followUpsOf([consultationId]),
    ]);
    return {
      consultation: consult,
      farm:
        farm === null
          ? { farmId: c.farmId }
          : {
              farmId: farm.id,
              farmCode: farm.farmCode,
              name: farm.name,
              productionTypes: farm.productionTypes ?? [],
              territoryCode: farm.location?.territoryCode ?? null,
              districtName: farm.location?.districtName ?? null,
            },
      flock,
      trend,
      history,
      prescriptions: rx,
      /** Future (phase 7). */
      labs: [],
      purchases: { consented: consult.share.purchasesAndRx, items: null },
      notes: notes.notes,
      addenda: notes.addenda,
      followUps: followUps[consultationId] ?? [],
    };
  }

  /** GET /vet/doctor/patients: farms consulted within the patient window. */
  async patients(staff: Staff) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const s = await this.deps.settingsService.snapshot();
    const rows = await this.deps.consultationsService.patientsOf(
      vet.id,
      new Date(Date.now() - s.patientWindowDays * 86_400_000),
    );
    const farms = await Promise.all(
      rows.map((r) => this.deps.farmClient.view(r.farmId).catch(() => null)),
    );
    return rows.map((r, i) => ({
      farmId: r.farmId,
      farmCode: farms[i]?.farmCode ?? null,
      name: farms[i]?.name ?? null,
      lastConsult: {
        consultationId: r.id,
        consultNo: r.consultNo,
        status: r.status,
        at: (r.slotStart ?? r.createdAt).toISOString(),
      },
    }));
  }

  /** GET /vet/doctor/patients/{farmId}: the patient record (404 outside the window). */
  async patient(staff: Staff, farmId: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    await this.requirePatient(vet.id, farmId);
    const [farm, flocks, history, rx] = await Promise.all([
      this.deps.farmClient.view(farmId),
      this.deps.flocksService.activeOfFarm(farmId),
      this.deps.consultationsService.historyOfFarm(farmId, 20),
      this.deps.prescriptionsService.forFarmCards(farmId, 20),
    ]);
    return {
      farm: {
        farmId,
        farmCode: farm?.farmCode ?? null,
        name: farm?.name ?? null,
        productionTypes: farm?.productionTypes ?? [],
      },
      flocks,
      consultations: history,
      prescriptions: rx,
      /** Future (phase 7). */
      labs: [],
    };
  }

  // ── for other features (through index.ts) ──

  /** The vet may treat this farm: a consult with it within `patientWindowDays` (else 404). */
  async requirePatient(vetId: string, farmId: string): Promise<void> {
    const [last, s] = await Promise.all([
      this.deps.consultationsService.latestConsulted(farmId, vetId),
      this.deps.settingsService.snapshot(),
    ]);
    const anchor = last === null ? null : (last.endedAt ?? last.slotStart ?? last.createdAt);
    if (anchor === null || anchor.getTime() < Date.now() - s.patientWindowDays * 86_400_000)
      throw new NotFoundError('Patient');
  }

  /** "My tests": field visits of a farm still ahead (CONDITIONAL or CONFIRMED). */
  async fieldVisitsOfFarm(farmId: string) {
    const rows = await this.repo.fieldVisitsOfFarm(farmId);
    const vets = await this.deps.vetsService.briefs([...new Set(rows.map((r) => r.vetId))]);
    return rows.map((f) => ({
      followUpId: f.id,
      title: 'Field visit',
      vetName: vets.get(f.vetId)?.name ?? null,
      date: f.dueDate === null ? null : ymd(f.dueDate),
      condition: f.condition,
      status: f.status,
    }));
  }

  /** Follow-ups per consultation (summary, workspace). */
  /** D-81 vet app: notes, addenda and follow-ups of many consults (no access check: ids are the vet's own). */
  async appClinical(consultationIds: readonly string[]) {
    if (consultationIds.length === 0) return { notes: [], addenda: [], followUps: [] };
    const [notes, addenda, followUps] = await Promise.all([
      this.repo.fullNotesOf(consultationIds),
      this.repo.addendaOf(consultationIds),
      this.repo.followUps(consultationIds),
    ]);
    return { notes, addenda, followUps };
  }

  async followUpsOf(consultationIds: readonly string[]) {
    const rows = await this.repo.followUps(consultationIds);
    const out: Record<string, ReturnType<typeof followUpView>[]> = {};
    for (const f of rows) (out[f.consultationId] ??= []).push(followUpView(f, null));
    return out;
  }

  /** Whether the summary of each consultation is final (home "recent consult" card). */
  async summaryReady(consultationIds: readonly string[]): Promise<Set<string>> {
    const rows = await this.repo.notesOf(consultationIds);
    return new Set(rows.filter((r) => r.finalizedAt !== null).map((r) => r.consultationId));
  }

  // ── jobs ──

  /**
   * Hourly: COMPLETED consults whose notes are not final → reminders at 12 h / 20 h, overdue at
   * 24 h (admin alert). Each stage once (reminderStage).
   */
  async notesReminders(now = new Date()): Promise<{ reminded: number; overdue: number }> {
    const ended = await this.deps.consultationsService.completedBetween(
      new Date(now.getTime() - 72 * HOUR),
      new Date(now.getTime() - 12 * HOUR),
    );
    const vets = await this.deps.vetsService.briefs(
      ended.flatMap((c) => (c.vetId === null ? [] : [c.vetId])),
    );
    let reminded = 0;
    let overdue = 0;
    for (const c of ended) {
      if (c.vetId === null || c.endedAt === null) continue;
      const vetId = c.vetId;
      const vetUserId = vets.get(vetId)?.userId ?? null;
      const recipientApp = vets.get(vetId)?.linkedUserType === 'VET' ? 'VET' : 'INTERNAL';
      const hours = (now.getTime() - c.endedAt.getTime()) / HOUR;
      const due = [...STAGES].reverse().find((s) => hours >= s.afterHours);
      if (due === undefined) continue;
      try {
        const sent = await this.deps.runInTransaction(async (tx) => {
          let n = await this.repo.note(c.id, tx);
          n ??= await this.repo.createNote(tx, { consultationId: c.id, vetId });
          if (n.finalizedAt !== null || n.reminderStage >= due.stage) return false;
          await this.repo.setReminderStage(tx, n.id, due.stage);
          await emitVetEvent(
            tx,
            VET_EVENTS.notesReminder,
            {
              consultationId: c.id,
              vetId,
              vetUserId,
              recipientApp,
              stage: due.stage,
              overdue: due.overdue,
              hoursSinceEnd: Math.floor(hours),
            },
            `consult:${c.id}`,
          );
          return true;
        });
        if (!sent) continue;
        if (due.overdue) {
          overdue += 1;
          this.deps.logger.warn({ consultationId: c.id, vetId }, 'clinical notes overdue (24 h)');
        } else reminded += 1;
      } catch (err) {
        this.deps.logger.error({ err, consultationId: c.id }, 'notes reminder failed');
      }
    }
    return { reminded, overdue };
  }
}
