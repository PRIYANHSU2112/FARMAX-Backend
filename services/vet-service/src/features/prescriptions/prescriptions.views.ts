import { type StatsRange, istRange, sumCounts, toCounts } from '@farmx/common/stats';
import { NotFoundError } from '@farmx/common/errors';

import type { FarmAccess } from '../../adapters/farm-access.js';
import type { FarmClient } from '../../adapters/farm-client.js';
import { createPdf, pdfWhen } from '../../adapters/pdf.js';
import type { RxSigner } from '../../adapters/signing.js';
import type { VetConfig } from '../../config/index.js';
import type { Farmer, Staff } from '../../middleware/guards.js';
import { addDays, daysBetween, todayIst, toDate, ymd } from '../../middleware/http.js';
import type { ConsultationsService } from '../consultations/index.js';
import type { VetsService } from '../vets/index.js';
import { verifiedUntilYear } from '../vets/index.js';
import type {
  ItemRow,
  PrescriptionsRepository,
  RxFlockRow,
  RxRow,
} from './prescriptions.repository.js';
import { safeDates, shortHash } from './prescriptions.rules.js';
import { flockOut, itemOut } from './prescriptions.service.js';
import {
  type AdminRxQuery,
  type FarmerListQuery,
  LIVE_RX,
  type RxStatus,
} from './prescriptions.types.js';

const SHARE_DAYS = 14;
const DOSE_TEXT: Record<string, string> = {
  MG_PER_KG_PER_DAY: 'mg/kg/day',
  MG_PER_KG_PER_DOSE: 'mg/kg per dose',
  ML_PER_L_WATER: 'ml per litre of water',
  G_PER_L_WATER: 'g per litre of water',
  G_PER_KG_FEED: 'g per kg of feed',
  DOSE_PER_BIRD: 'dose per bird',
};
const UNIT_LABEL: Record<string, string> = { VIAL: 'vials', SACHET: 'sachets', DOSE: 'doses' };

/** Dispensed progress per item (phase 6 fills it from rx_dispenses; zero until then). */
/** Net dispensed base qty per Rx line + auto-repeat progress per Rx (dispensing / repeats). */
export type ListProgress = (
  rxIds: string[],
  itemIds: string[],
) => Promise<{
  dispensed: ReadonlyMap<string, number>;
  repeats: ReadonlyMap<string, { planId: string; sent: number; total: number }>;
}>;

const badgesOf = (rx: RxRow, today: string): string[] => {
  const b: string[] = [];
  const expired =
    rx.status === 'EXPIRED' ||
    (rx.validTill !== null && ymd(rx.validTill) < today && LIVE_RX.includes(rx.status));
  if (expired) b.push('EXPIRED');
  else if (rx.status === 'ACTIVE') b.push('ACTIVE');
  else if (rx.status === 'PARTLY_DISPENSED') b.push('PARTLY_DISPENSED');
  else if (rx.status === 'FULLY_DISPENSED') b.push('FULLY_DISPENSED');
  else b.push(rx.status);
  if (rx.isAntimicrobial) b.push('ANTIMICROBIAL');
  if (rx.repeatConfig !== null) b.push('AUTO_REPEAT');
  return b;
};

const courseDaysOf = (rx: RxRow, items: readonly ItemRow[], today: string) => {
  const total = Math.max(1, ...items.map((i) => i.durationDays));
  if (rx.issuedAt === null) return { done: 0, total };
  const start = todayIst(rx.issuedAt);
  return { done: Math.min(total, Math.max(0, daysBetween(start, today) + 1)), total };
};

/**
 * Prescription reads (D-63 phase 5; Figma 10, 11, 15, 16, 17): the farmer list with filters and
 * progress, RX detail, the in-app document, the PDF (rendered from the SIGNED payload, with a QR to
 * the public verify page), share links, the medical record, "Ask for Review", the public verify
 * page, and the admin / doctor lists. Drafts are never shown to farmers.
 */
export class PrescriptionsViews {
  constructor(
    private readonly deps: {
      prescriptionsRepository: PrescriptionsRepository;
      vetsService: VetsService;
      consultationsService: ConsultationsService;
      farmAccess: FarmAccess;
      farmClient: FarmClient;
      rxSigner: RxSigner;
      config: Readonly<VetConfig>;
    },
  ) {}

  private get repo() {
    return this.deps.prescriptionsRepository;
  }

  // ── farmer ──

  /** GET /prescriptions?farmId&filter (ALL, ACTIVE, PARTLY_DISPENSED, ANTIMICROBIAL). */
  async list(farmer: Farmer, q: FarmerListQuery, progress: ListProgress) {
    await this.deps.farmAccess.require(farmer.userId, q.farmId);
    const statuses: readonly RxStatus[] | undefined =
      q.filter === 'ACTIVE'
        ? ['ACTIVE']
        : q.filter === 'PARTLY_DISPENSED'
          ? ['PARTLY_DISPENSED']
          : undefined;
    const rows = await this.repo.listForFarm({
      farmId: q.farmId,
      ...(statuses === undefined ? {} : { statuses }),
      ...(q.filter === 'ANTIMICROBIAL' ? { antimicrobial: true } : {}),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    const pageRows = rows.slice(0, q.limit);
    const ids = pageRows.map((r) => r.id);
    const [items, flocks, vets] = await Promise.all([
      this.repo.itemsOf(ids),
      this.repo.flocksOf(ids),
      this.deps.vetsService.briefs(pageRows.map((r) => r.vetId)),
    ]);
    const { dispensed, repeats } = await progress(
      ids,
      items.map((i) => i.id),
    );
    const today = todayIst();
    return {
      items: pageRows.map((rx) => {
        const its = items.filter((i) => i.rxId === rx.id);
        const fl = flocks.filter((f) => f.rxId === rx.id);
        const dates = rx.issuedAt === null ? null : safeDates(todayIst(rx.issuedAt), its);
        const vet = vets.get(rx.vetId);
        const perItem = its.map((i) => {
          const done = dispensed.get(i.id) ?? 0;
          const prescribedPacks = Math.ceil(Number(i.prescribedQty) / Number(i.packSize));
          return {
            name: i.productName,
            unitLabel: UNIT_LABEL[i.packUnit] ?? 'packs',
            dispensedPacks: Math.floor(done / Number(i.packSize)),
            prescribedPacks,
          };
        });
        const withdrawal = {
          eggDays: Math.max(0, ...its.map((i) => i.withdrawalEggDays)),
          meatDays: Math.max(0, ...its.map((i) => i.withdrawalMeatDays)),
          ended: dates !== null && today > dates.eggsSafeOn && today > dates.meatSafeOn,
        };
        const badges = badgesOf(rx, today);
        return {
          rxId: rx.id,
          rxNo: rx.rxNo,
          shedNames: fl.map((f) => f.shedName),
          badges,
          status: rx.status,
          validTill: rx.validTill === null ? null : ymd(rx.validTill),
          expiredOn: badges.includes('EXPIRED') && rx.validTill !== null ? ymd(rx.validTill) : null,
          diagnosis: rx.provisionalDiagnosis,
          vet: { vetId: rx.vetId, name: vet?.name ?? null, photoUrl: vet?.photoUrl ?? null },
          itemNames: its.map((i) => i.productName),
          dispensed: {
            doneItems: perItem.filter((p) => p.dispensedPacks >= p.prescribedPacks).length,
            totalItems: perItem.length,
            perItem,
          },
          repeat: (() => {
            const p = repeats.get(rx.id);
            return p === undefined ? null : { planId: p.planId, sent: p.sent, total: p.total };
          })(),
          courseDays: courseDaysOf(rx, its, today),
          withdrawal,
          primaryAction: badges.includes('EXPIRED')
            ? 'ASK_FOR_REVIEW'
            : rx.repeatConfig !== null
              ? 'VIEW_SCHEDULE'
              : rx.status === 'ACTIVE' || rx.status === 'PARTLY_DISPENSED'
                ? 'ADD_TO_CART'
                : rx.isAntimicrobial
                  ? 'VIEW_MEDICAL_RECORD'
                  : 'VIEW_PRESCRIPTION',
        };
      }),
      nextCursor: rows.length > q.limit ? (pageRows.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** GET /prescriptions/{id} (C-19b RX detail). */
  async detail(farmer: Farmer, id: string) {
    const rx = await this.farmerRx(farmer, id);
    const [items, flocks, vet, farm] = await Promise.all([
      this.repo.itemsOf([id]),
      this.repo.flocksOf([id]),
      this.deps.vetsService.publicProfile(rx.vetId).catch(() => null),
      this.deps.farmClient.view(rx.farmId),
    ]);
    const today = todayIst();
    const consultNo =
      rx.consultationId === null
        ? null
        : (await this.deps.consultationsService.pairOf(rx.consultationId)).consultNo;
    return {
      rxId: rx.id,
      rxNo: rx.rxNo,
      status: rx.status,
      badges: badgesOf(rx, today),
      vet: this.vetBlock(rx, vet, today),
      issuedAt: rx.issuedAt?.toISOString() ?? null,
      validTill: rx.validTill === null ? null : ymd(rx.validTill),
      validDays: rx.validDays,
      medicalRecord: {
        farmCode: farm?.farmCode ?? null,
        flocks: flocks.map((f) => ({
          shedName: f.shedName,
          birdType: f.birdType,
          weekInLay: Math.floor(f.ageDays / 7) + 1,
        })),
        strength: flocks.reduce((s, f) => s + f.strengthSnapshot, 0),
        affected: flocks.reduce((s, f) => s + f.affectedCount, 0),
        diagnosis: rx.provisionalDiagnosis,
      },
      items: items.map((i) => ({
        ...itemOut(i),
        doseText: `${i.dose.toFixed(3).replace(/\.?0+$/, '')} ${DOSE_TEXT[i.doseUnit] ?? i.doseUnit}`,
        formula: {
          text: i.formulaText,
          explanation: `Based on ${String(flocks.reduce((s, f) => s + f.affectedCount, 0))} treated birds`,
        },
      })),
      safeDates: rx.issuedAt === null ? null : safeDates(todayIst(rx.issuedAt), items),
      signature: {
        signedAt: rx.issuedAt?.toISOString() ?? null,
        consultNo,
        shortHash: rx.signatureHash === null ? null : shortHash(rx.signatureHash),
        pdfReady: rx.signatureHash !== null,
      },
      supersededById: rx.supersededById,
    };
  }

  /** GET /prescriptions/{id}/document (C-20c in-app view): everything the PDF prints. */
  async document(farmer: Farmer, id: string) {
    const rx = await this.farmerRx(farmer, id);
    return this.documentOf(rx);
  }

  /** GET /prescriptions/{id}/pdf: rendered from the signed payload (deterministic, ETag). */
  async pdf(farmer: Farmer, id: string) {
    const rx = await this.farmerRx(farmer, id);
    return this.renderPdf(rx);
  }

  /** POST /prescriptions/{id}/share: a 14-day public link (validity + vet registration only). */
  async share(farmer: Farmer, id: string) {
    const rx = await this.farmerRx(farmer, id);
    const token = await this.repo.createToken({
      kind: 'RX',
      targetId: rx.id,
      createdBy: farmer.userId,
      expiresAt: new Date(Date.now() + SHARE_DAYS * 86_400_000),
    });
    const url = this.publicUrl(this.deps.rxSigner.token(token.id));
    return {
      url,
      expiresAt: token.expiresAt.toISOString(),
      whatsappText: `Prescription ${rx.rxNo ?? ''} from FarmX Vet — verify it here: ${url}`,
    };
  }

  /** GET /prescriptions/{id}/medical-record (Antimicrobial-1). */
  async medicalRecord(farmer: Farmer, id: string) {
    const rx = await this.farmerRx(farmer, id);
    const [items, outcome, vet] = await Promise.all([
      this.repo.itemsOf([id]),
      this.repo.outcome(id),
      this.deps.vetsService.briefs([rx.vetId]),
    ]);
    const today = todayIst();
    const v = vet.get(rx.vetId);
    const payload = rx.signedPayload as {
      vetRegistration?: { council: string; no: string };
    } | null;
    return {
      rxId: rx.id,
      rxNo: rx.rxNo,
      status: rx.status,
      courseDays: courseDaysOf(rx, items, today),
      summaryText: `${rx.provisionalDiagnosis}: ${items.map((i) => `${i.productName} ${String(i.durationDays)} days`).join(', ')}`,
      outcome:
        outcome === null
          ? null
          : {
              initialAssessment: outcome.initialAssessment,
              recoveryRatePct: outcome.recoveryRatePct?.toFixed(2) ?? null,
              mortalityStoppedDay: outcome.mortalityStoppedDay,
              waterIntakePct: outcome.waterIntakePct?.toFixed(2) ?? null,
              notes: outcome.notes,
            },
      clearance:
        outcome?.clearanceCertifiedOn == null
          ? null
          : { certifiedOn: ymd(outcome.clearanceCertifiedOn), text: outcome.clearanceText },
      signOff: { vetName: v?.name ?? null, registration: payload?.vetRegistration ?? null },
      pdfUrl: `/v1/vet/prescriptions/${rx.id}/pdf`,
    };
  }

  /** POST /prescriptions/{id}/review-request: the prefill of "Book a consult" (same vet, context.rxId). */
  async reviewRequest(farmer: Farmer, id: string) {
    const rx = await this.farmerRx(farmer, id);
    const flocks = await this.repo.flocksOf([id]);
    return {
      prefill: {
        farmId: rx.farmId,
        vetId: rx.vetId,
        flockId: flocks[0]?.flockId ?? null,
        context: { rxId: rx.id },
        observation: `Review of ${rx.rxNo ?? 'prescription'} (${rx.provisionalDiagnosis})`,
      },
    };
  }

  // ── public ──

  /** GET /vet/public/rx/{token}: validity + vet registration only (QR on the PDF, trader link). */
  async verifyPublic(token: string) {
    const tokenId = this.deps.rxSigner.tokenId(token);
    const row = tokenId === null ? null : await this.repo.tokenById(tokenId);
    if (row?.kind !== 'RX' || row.revokedAt !== null || row.expiresAt.getTime() < Date.now())
      throw new NotFoundError('Link');
    const rx = await this.repo.byId(row.targetId);
    if (rx === null || rx.status === 'DRAFT' || rx.signatureHash === null || rx.signKid === null)
      throw new NotFoundError('Link');
    const payload = rx.signedPayload as { vetRegistration: { council: string; no: string } };
    const vet = (await this.deps.vetsService.briefs([rx.vetId])).get(rx.vetId);
    const today = todayIst();
    return {
      rxNo: rx.rxNo,
      status: rx.status,
      valid: LIVE_RX.includes(rx.status) && rx.validTill !== null && ymd(rx.validTill) >= today,
      issuedAt: rx.issuedAt?.toISOString() ?? null,
      validTill: rx.validTill === null ? null : ymd(rx.validTill),
      vet: { name: vet?.name ?? null, registration: payload.vetRegistration },
      signatureValid: this.deps.rxSigner.verify(rx.signedPayload, rx.signKid, rx.signatureHash),
      shortHash: shortHash(rx.signatureHash),
    };
  }

  // ── admin / doctor ──

  /** Issued prescriptions created on India days `from` … `to`, of the vets the caller covers. */
  async stats(staff: Staff, range: StatsRange) {
    const rows = await this.repo.stats(
      istRange(range),
      await this.deps.vetsService.scopedVetIds(staff, 'vets.view'),
    );
    return {
      from: range.from,
      to: range.to,
      total: sumCounts(rows),
      byStatus: toCounts(rows.map((r) => ({ key: r.status, count: r.count }))),
      antimicrobial: sumCounts(rows.filter((r) => r.antimicrobial)),
    };
  }

  async adminList(staff: Staff, q: AdminRxQuery) {
    let vetIds = await this.deps.vetsService.scopedVetIds(staff, 'vets.view');
    if (q.vetId !== undefined) {
      if (vetIds !== undefined && !vetIds.includes(q.vetId))
        return { items: [], nextCursor: null, limit: q.limit };
      vetIds = [q.vetId];
    }
    const rows = await this.repo.adminList({
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(vetIds === undefined ? {} : { vetIds }),
      ...(q.farmId === undefined ? {} : { farmId: q.farmId }),
      ...(q.antimicrobial === undefined ? {} : { antimicrobial: q.antimicrobial }),
      ...(q.from === undefined ? {} : { from: toDate(q.from) }),
      ...(q.to === undefined ? {} : { to: toDate(addDays(q.to, 1)) }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
      take: q.limit + 1,
    });
    return this.cards(rows, q.limit);
  }

  async adminGet(staff: Staff, id: string) {
    const rx = await this.repo.byId(id);
    if (rx === null || rx.status === 'DRAFT') throw new NotFoundError('Prescription');
    await this.deps.vetsService.visibleVet(staff, rx.vetId, 'vets.view').catch(() => {
      throw new NotFoundError('Prescription');
    });
    const [items, flocks, warnings, outcome] = await Promise.all([
      this.repo.itemsOf([id]),
      this.repo.flocksOf([id]),
      this.repo.warningsOf(id),
      this.repo.outcome(id),
    ]);
    return {
      ...(await this.documentOf(rx)),
      status: rx.status,
      statusReason: rx.statusReason,
      flocks: flocks.map(flockOut),
      items: items.map(itemOut),
      warnings: warnings.map((w) => ({
        type: w.type,
        status: w.status,
        lineNo: w.lineNo,
        message: w.message,
        overrideReason: w.overrideReason,
      })),
      outcome,
      signatureValid:
        rx.signatureHash !== null &&
        rx.signKid !== null &&
        this.deps.rxSigner.verify(rx.signedPayload, rx.signKid, rx.signatureHash),
    };
  }

  /** GET /admin/vet/prescriptions/export (CSV, ≤ 5000 rows of the filter). */
  async exportCsv(staff: Staff, q: AdminRxQuery): Promise<string> {
    const head = 'rxNo,issuedAt,validTill,status,antimicrobial,farmId,vetId,diagnosis,items';
    const lines: string[] = [head];
    let cursor = q.cursor;
    while (lines.length <= 5000) {
      const page = await this.adminList(staff, {
        ...q,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      for (const r of page.items)
        lines.push(
          [
            r.rxNo,
            r.issuedAt,
            r.validTill,
            r.status,
            r.isAntimicrobial ? 'yes' : 'no',
            r.farmId,
            r.vetId,
            r.diagnosis,
            r.itemNames.join(' | '),
          ]
            .map(csv)
            .join(','),
        );
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return `${lines.join('\n')}\n`;
  }

  async vetList(staff: Staff, q: { status?: RxStatus; cursor?: string; limit: number }) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    const rows = await this.repo.listForVet({ vetId: vet.id, ...q, take: q.limit + 1 });
    return this.cards(rows, q.limit);
  }

  // ── shared ──

  private async farmerRx(farmer: Farmer, id: string): Promise<RxRow> {
    const rx = await this.repo.byId(id);
    if (rx === null || rx.status === 'DRAFT') throw new NotFoundError('Prescription');
    try {
      await this.deps.farmAccess.require(farmer.userId, rx.farmId);
    } catch (err) {
      if (err instanceof NotFoundError) throw new NotFoundError('Prescription');
      throw err;
    }
    return rx;
  }

  private vetBlock(
    rx: RxRow,
    profile: Awaited<ReturnType<VetsService['publicProfile']>> | null,
    today: string,
  ) {
    const payload = rx.signedPayload as {
      vetRegistration?: { council: string; no: string };
    } | null;
    const v = profile?.vet;
    return {
      vetId: rx.vetId,
      name: v?.name ?? null,
      photoUrl: v?.photoUrl ?? null,
      degrees: v?.degrees ?? [],
      registration: payload?.vetRegistration ?? null,
      rating:
        v === undefined || v.ratingCount === 0
          ? null
          : Math.round((v.ratingSum / v.ratingCount) * 10) / 10,
      reviewCount: v?.ratingCount ?? 0,
      verifiedUntilYear:
        v === undefined
          ? null
          : verifiedUntilYear(
              v.registrationVerifiedAt !== null,
              ymd(v.registrationValidTill),
              today,
            ),
    };
  }

  private async documentOf(rx: RxRow) {
    const [items, flocks, vet, farm, qr] = await Promise.all([
      this.repo.itemsOf([rx.id]),
      this.repo.flocksOf([rx.id]),
      this.deps.vetsService.briefs([rx.vetId]),
      this.deps.farmClient.view(rx.farmId),
      this.repo.qrToken(rx.id),
    ]);
    const payload = rx.signedPayload as {
      vetRegistration?: { council: string; no: string };
    } | null;
    return {
      rxId: rx.id,
      rxNo: rx.rxNo,
      clinic: { name: 'FarmX Vet', tagline: 'Signed digital prescription' },
      farmId: rx.farmId,
      farmCode: farm?.farmCode ?? null,
      farmName: farm?.name ?? null,
      issuedAt: rx.issuedAt?.toISOString() ?? null,
      validTill: rx.validTill === null ? null : ymd(rx.validTill),
      affected: {
        flocks: flocks.map((f) => `${f.shedName} · ${f.birdType}`),
        birds: flocks.reduce((s, f) => s + f.affectedCount, 0),
      },
      diagnosis: rx.provisionalDiagnosis,
      isAntimicrobial: rx.isAntimicrobial,
      items: items.map((i) => ({
        name: i.productName,
        activeText: i.activeText,
        dose: `${i.dose.toFixed(3).replace(/\.?0+$/, '')} ${DOSE_TEXT[i.doseUnit] ?? i.doseUnit}`,
        route: i.route,
        frequency: i.frequency,
        durationDays: i.durationDays,
        quantity: `${i.prescribedQty.toFixed(3)} ${i.packUnit.toLowerCase()}`,
        withdrawal: { eggDays: i.withdrawalEggDays, meatDays: i.withdrawalMeatDays },
      })),
      residueWarning: 'Do not sell eggs or birds before the safe dates printed for each medicine.',
      safeDates: rx.issuedAt === null ? null : safeDates(todayIst(rx.issuedAt), items),
      vet: {
        name: vet.get(rx.vetId)?.name ?? null,
        registration: payload?.vetRegistration ?? null,
      },
      signature:
        rx.signatureHash === null
          ? null
          : { shortHash: shortHash(rx.signatureHash), kid: rx.signKid },
      verifyUrl: qr === null ? null : this.publicUrl(this.deps.rxSigner.token(qr.id)),
      /** Future (FMS). */
      shedHistory: null,
    };
  }

  private async renderPdf(rx: RxRow) {
    const d = await this.documentOf(rx);
    const b = createPdf(`Prescription ${d.rxNo ?? ''}`, rx.issuedAt ?? new Date());
    b.header(
      'Prescription',
      d.rxNo ?? '',
      `Issued ${pdfWhen(d.issuedAt)} · valid till ${d.validTill ?? '—'}${d.isAntimicrobial ? ' · ANTIMICROBIAL' : ''}`,
    );
    b.rows([
      ['Farm', `${d.farmName ?? ''} (${d.farmCode ?? d.farmId})`],
      ['Flocks', d.affected.flocks.join(', ')],
      ['Birds treated', d.affected.birds],
      ['Diagnosis', d.diagnosis],
    ]);
    b.section('Medicines');
    for (const [n, i] of d.items.entries()) {
      b.paragraph(`${String(n + 1)}. ${i.name} — ${i.activeText}`, { size: 10 });
      b.paragraph(
        `${i.dose} · ${i.route} · ${i.frequency} · ${String(i.durationDays)} days · quantity ${i.quantity} · withdrawal eggs ${String(i.withdrawal.eggDays)} d / meat ${String(i.withdrawal.meatDays)} d`,
        { muted: true },
      );
    }
    if (d.safeDates !== null)
      b.rows([
        ['Last dose', d.safeDates.lastDoseOn],
        ['Eggs safe from', d.safeDates.eggsSafeOn],
        ['Meat safe from', d.safeDates.meatSafeOn],
      ]);
    b.paragraph(d.residueWarning, { muted: true });
    b.section('Signed by');
    b.rows([
      ['Vet', d.vet.name],
      [
        'Registration',
        d.vet.registration === null
          ? null
          : `${d.vet.registration.council} ${d.vet.registration.no}`,
      ],
      [
        'Signature',
        d.signature === null ? null : `${d.signature.shortHash} (key ${d.signature.kid ?? ''})`,
      ],
    ]);
    if (d.verifyUrl !== null)
      await b.qr(d.verifyUrl, `Scan to verify this prescription: ${d.verifyUrl}`);
    b.footer(
      'FarmX Vet digital prescription. Valid only as verified on the QR link. Supersessions and cancellations are shown there.',
    );
    b.doc.end();
    return {
      pdf: await b.done,
      etag: `"rx-${rx.signatureHash ?? rx.id}"`,
      fileName: `${d.rxNo ?? 'prescription'}.pdf`,
    };
  }

  private async cards(rows: RxRow[], limit: number) {
    const page = rows.slice(0, limit);
    const items = await this.repo.itemsOf(page.map((r) => r.id));
    return {
      items: page.map((r) => ({
        rxId: r.id,
        rxNo: r.rxNo,
        status: r.status,
        farmId: r.farmId,
        vetId: r.vetId,
        issuedAt: r.issuedAt?.toISOString() ?? null,
        validTill: r.validTill === null ? null : ymd(r.validTill),
        diagnosis: r.provisionalDiagnosis,
        isAntimicrobial: r.isAntimicrobial,
        itemNames: items.filter((i) => i.rxId === r.id).map((i) => i.productName),
      })),
      nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
      limit,
    };
  }

  private publicUrl(token: string) {
    return `${this.deps.config.PUBLIC_BASE_URL}/v1/vet/public/rx/${token}`;
  }
}

const csv = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
  // Formula injection guard + quoting.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export type { RxFlockRow };
