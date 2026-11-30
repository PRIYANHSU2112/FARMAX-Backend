import { NotFoundError } from '@farmx/common/errors';
import type { RunInTransaction } from '@farmx/database';

import type { FarmAccess } from '../../adapters/farm-access.js';
import type { FarmClient } from '../../adapters/farm-client.js';
import { type Farmer, type Staff, staffActor } from '../../middleware/guards.js';
import { conflict, invalid, versionConflict } from '../../middleware/http.js';
import type { AuditService } from '../audit/index.js';
import type { ClinicalService } from '../clinical/index.js';
import type { SettingsService } from '../settings/index.js';
import type { VetsService } from '../vets/index.js';
import type { LabsRepository, SlotRow, TestRow } from './labs.repository.js';
import type { LabTestInput } from './labs.types.js';

const SLOT_DAYS = 14;

const testView = (t: TestRow, category: string | null, lab: string | null) => ({
  testId: t.id,
  name: t.name,
  category,
  labId: t.labId,
  labName: lab,
  sampleType: t.sampleType,
  price: t.price.toFixed(2),
  tatDays: t.tatDays,
  sampleGuide: t.sampleGuide,
  pickupInstructions: t.pickupInstructions,
  timelineSteps: t.timelineSteps,
  resultTemplate: t.resultTemplate,
  resultConfig: t.resultConfig,
  active: t.active,
  version: t.version,
});

const slotView = (s: SlotRow, lab: string | null) => ({
  slotId: s.id,
  labId: s.labId,
  labName: lab,
  territoryCode: s.territoryCode,
  startsAt: s.startsAt.toISOString(),
  endsAt: s.endsAt.toISOString(),
  capacity: s.capacity,
  booked: s.booked,
  available: Math.max(0, s.capacity - s.booked),
  active: s.active,
  version: s.version,
});

/**
 * Lab catalog (D-63 phase 7; Figma Lab tests "Kisan redesign" + Browse Catalog): categories, tests,
 * pickup slots for the farmer; full CRUD for the admin (deactivate, never delete; capacity never
 * below what is booked).
 */
export class LabsCatalog {
  constructor(
    private readonly deps: {
      labsRepository: LabsRepository;
      runInTransaction: RunInTransaction;
      settingsService: SettingsService;
      auditService: AuditService;
      farmAccess: FarmAccess;
      farmClient: FarmClient;
      vetsService: VetsService;
      clinicalService: ClinicalService;
    },
  ) {}

  private get repo() {
    return this.deps.labsRepository;
  }

  // ── farmer ──

  /** GET /labs/categories: the chips (All Tests is the app's own chip). */
  async categories() {
    return (await this.repo.categories(true)).map((c) => ({
      categoryId: c.id,
      code: c.code,
      name: c.name,
    }));
  }

  /** GET /labs/catalog?category&q&cursor. */
  async catalog(q: { category?: string; q?: string; cursor?: string; limit: number }) {
    const cat = q.category === undefined ? null : await this.repo.categoryByCode(q.category);
    if (q.category !== undefined && cat === null)
      return { items: [], nextCursor: null, limit: q.limit };
    const rows = await this.repo.tests({
      activeOnly: true,
      take: q.limit + 1,
      ...(cat === null ? {} : { categoryId: cat.id }),
      ...(q.q === undefined ? {} : { q: q.q }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
    });
    const page = rows.slice(0, q.limit);
    const [cats, labs] = await Promise.all([
      this.repo.categoriesByIds(page.map((t) => t.categoryId)),
      this.repo.labsByIds(page.map((t) => t.labId)),
    ]);
    return {
      items: page.map((t) => {
        const v = testView(
          t,
          cats.find((c) => c.id === t.categoryId)?.name ?? null,
          labs.find((l) => l.id === t.labId)?.name ?? null,
        );
        return {
          testId: v.testId,
          name: v.name,
          category: v.category,
          labName: v.labName,
          sampleType: v.sampleType,
          price: v.price,
          tatDays: v.tatDays,
          sampleGuide: v.sampleGuide,
        };
      }),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  /** GET /labs/tests/{id}. */
  async test(id: string) {
    const t = await this.repo.testById(id);
    if (t?.active !== true) throw new NotFoundError('Lab test');
    const [cat, lab] = await Promise.all([
      this.repo.categoryById(t.categoryId),
      this.repo.labById(t.labId),
    ]);
    const v = testView(t, cat?.name ?? null, lab?.name ?? null);
    return {
      testId: v.testId,
      name: v.name,
      category: v.category,
      labId: v.labId,
      labName: v.labName,
      sampleType: v.sampleType,
      price: v.price,
      tatDays: v.tatDays,
      sampleGuide: v.sampleGuide,
      pickupInstructions: v.pickupInstructions,
      timelineSteps: v.timelineSteps,
      resultTemplate: v.resultTemplate,
    };
  }

  /** GET /labs/pickup-slots?farmId&from&testIds: open slots serving the farm (14 days). */
  async pickupSlots(farmer: Farmer, q: { farmId: string; from?: string; testIds?: string[] }) {
    const farm = await this.deps.farmAccess.require(farmer.userId, q.farmId, 'read');
    const tests = q.testIds === undefined ? [] : await this.repo.testsByIds(q.testIds);
    return this.openSlots(
      farm.territoryCode,
      q.from,
      tests.length === 0 ? undefined : [...new Set(tests.map((t) => t.labId))],
    );
  }

  /** GET /vet/doctor/labs/pickup-slots?farmId: a patient farm's open slots (vet request). */
  async pickupSlotsForVet(staff: Staff, farmId: string, from?: string) {
    const vet = await this.deps.vetsService.vetOfUser(staff.userId);
    await this.deps.clinicalService.requirePatient(vet.id, farmId);
    const farm = await this.deps.farmClient.view(farmId);
    return this.openSlots(farm?.location?.territoryCode ?? null, from, undefined);
  }

  private async openSlots(
    territoryCode: string | null,
    fromDate: string | undefined,
    labIds: string[] | undefined,
  ) {
    const s = await this.deps.settingsService.snapshot();
    const earliest = Date.now() + s.labMinLeadHours * 3_600_000;
    const from = new Date(
      Math.max(earliest, fromDate === undefined ? 0 : Date.parse(`${fromDate}T00:00:00+05:30`)),
    );
    const rows = await this.repo.slots({
      from,
      to: new Date(from.getTime() + SLOT_DAYS * 86_400_000),
      territoryCode,
      activeOnly: true,
      take: 200,
      ...(labIds === undefined ? {} : { labIds }),
    });
    const labs = await this.repo.labsByIds(rows.map((r) => r.labId));
    return rows
      .filter((r) => r.booked < r.capacity && labs.some((l) => l.id === r.labId && l.active))
      .map((r) => {
        const v = slotView(r, labs.find((l) => l.id === r.labId)?.name ?? null);
        return {
          slotId: v.slotId,
          labId: v.labId,
          labName: v.labName,
          startsAt: v.startsAt,
          endsAt: v.endsAt,
          available: v.available,
        };
      });
  }

  // ── admin: labs ──

  async adminLabs() {
    return (await this.repo.labs()).map((l) => ({
      labId: l.id,
      name: l.name,
      address: l.address,
      nodeIds: l.nodeIds,
      active: l.active,
      version: l.version,
    }));
  }

  async createLab(staff: Staff, input: { name: string; address: string; nodeIds?: string[] }) {
    const l = await this.repo.createLab({
      name: input.name,
      address: input.address,
      nodeIds: input.nodeIds ?? [],
    });
    await this.audit(staff, 'lab.create', l.id, input);
    return {
      labId: l.id,
      name: l.name,
      address: l.address,
      nodeIds: l.nodeIds,
      active: l.active,
      version: l.version,
    };
  }

  async updateLab(
    staff: Staff,
    id: string,
    ifMatch: number,
    input: { name?: string; address?: string; nodeIds?: string[]; active?: boolean },
  ) {
    const l = await this.repo.updateLab(id, ifMatch, input);
    if (l === null) throw versionConflict((await this.repo.labById(id))?.version ?? null);
    await this.audit(staff, 'lab.update', id, input);
    return {
      labId: l.id,
      name: l.name,
      address: l.address,
      nodeIds: l.nodeIds,
      active: l.active,
      version: l.version,
    };
  }

  // ── admin: categories ──

  async adminCategories() {
    return (await this.repo.categories(false)).map((c) => ({
      categoryId: c.id,
      code: c.code,
      name: c.name,
      sortOrder: c.sortOrder,
      active: c.active,
      version: c.version,
    }));
  }

  async createCategory(staff: Staff, input: { code: string; name: string; sortOrder?: number }) {
    if ((await this.repo.categoryByCode(input.code)) !== null)
      throw conflict('CODE_TAKEN', `Category ${input.code} exists`);
    const c = await this.repo.createCategory({
      code: input.code,
      name: input.name,
      sortOrder: input.sortOrder ?? 0,
    });
    await this.audit(staff, 'lab_category.create', c.id, input);
    return {
      categoryId: c.id,
      code: c.code,
      name: c.name,
      sortOrder: c.sortOrder,
      active: c.active,
      version: c.version,
    };
  }

  async updateCategory(
    staff: Staff,
    id: string,
    ifMatch: number,
    input: { name?: string; sortOrder?: number; active?: boolean },
  ) {
    const c = await this.repo.updateCategory(id, ifMatch, input);
    if (c === null) throw versionConflict((await this.repo.categoryById(id))?.version ?? null);
    await this.audit(staff, 'lab_category.update', id, input);
    return {
      categoryId: c.id,
      code: c.code,
      name: c.name,
      sortOrder: c.sortOrder,
      active: c.active,
      version: c.version,
    };
  }

  // ── admin: tests ──

  async adminTests(q: {
    categoryId?: string;
    labId?: string;
    q?: string;
    cursor?: string;
    limit: number;
  }) {
    const rows = await this.repo.tests({
      activeOnly: false,
      take: q.limit + 1,
      ...(q.categoryId === undefined ? {} : { categoryId: q.categoryId }),
      ...(q.labId === undefined ? {} : { labId: q.labId }),
      ...(q.q === undefined ? {} : { q: q.q }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
    });
    const page = rows.slice(0, q.limit);
    const [cats, labs] = await Promise.all([
      this.repo.categoriesByIds(page.map((t) => t.categoryId)),
      this.repo.labsByIds(page.map((t) => t.labId)),
    ]);
    return {
      items: page.map((t) =>
        testView(
          t,
          cats.find((c) => c.id === t.categoryId)?.name ?? null,
          labs.find((l) => l.id === t.labId)?.name ?? null,
        ),
      ),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async createTest(staff: Staff, input: LabTestInput) {
    await this.checkTestRefs(input.labId, input.categoryId);
    this.checkConfig(input.resultTemplate, input.resultConfig ?? null);
    const t = await this.repo.createTest({
      labId: input.labId,
      categoryId: input.categoryId,
      name: input.name,
      sampleType: input.sampleType,
      price: input.price,
      tatDays: input.tatDays,
      sampleGuide: input.sampleGuide,
      pickupInstructions: input.pickupInstructions ?? null,
      resultTemplate: input.resultTemplate,
      ...(input.timelineSteps == null ? {} : { timelineSteps: input.timelineSteps }),
      ...(input.resultConfig == null ? {} : { resultConfig: input.resultConfig as object }),
    });
    await this.audit(staff, 'lab_test.create', t.id, { name: t.name, price: input.price });
    return testView(t, null, null);
  }

  async updateTest(
    staff: Staff,
    id: string,
    ifMatch: number,
    input: Partial<LabTestInput> & { active?: boolean },
  ) {
    const cur = await this.repo.testById(id);
    if (cur === null) throw new NotFoundError('Lab test');
    if (input.labId !== undefined || input.categoryId !== undefined)
      await this.checkTestRefs(input.labId ?? cur.labId, input.categoryId ?? cur.categoryId);
    if (input.resultTemplate !== undefined || input.resultConfig !== undefined)
      this.checkConfig(
        input.resultTemplate ?? cur.resultTemplate,
        input.resultConfig === undefined ? cur.resultConfig : input.resultConfig,
      );
    const { timelineSteps, resultConfig, ...rest } = input;
    const t = await this.repo.updateTest(id, ifMatch, {
      ...rest,
      ...(timelineSteps === undefined ? {} : { timelineSteps: timelineSteps ?? [] }),
      ...(resultConfig === undefined ? {} : { resultConfig: (resultConfig ?? {}) as object }),
    });
    if (t === null) throw versionConflict(cur.version);
    await this.audit(staff, 'lab_test.update', id, rest);
    return testView(t, null, null);
  }

  // ── admin: pickup slots ──

  async adminSlots(q: { labId?: string; from?: string; cursor?: string; limit: number }) {
    const rows = await this.repo.slots({
      from:
        q.from === undefined
          ? new Date(Date.now() - 86_400_000)
          : new Date(`${q.from}T00:00:00+05:30`),
      activeOnly: false,
      take: q.limit + 1,
      ...(q.labId === undefined ? {} : { labIds: [q.labId] }),
      ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
    });
    const page = rows.slice(0, q.limit);
    const labs = await this.repo.labsByIds(page.map((r) => r.labId));
    return {
      items: page.map((r) => slotView(r, labs.find((l) => l.id === r.labId)?.name ?? null)),
      nextCursor: rows.length > q.limit ? (page.at(-1)?.id ?? null) : null,
      limit: q.limit,
    };
  }

  async createSlot(
    staff: Staff,
    input: {
      labId: string;
      territoryCode?: string | null;
      startsAt: Date;
      endsAt: Date;
      capacity: number;
    },
  ) {
    if ((await this.repo.labById(input.labId)) === null) throw invalid('body.labId', 'unknown lab');
    if (input.endsAt <= input.startsAt) throw invalid('body.endsAt', 'must be after startsAt');
    const s = await this.repo.createSlot({
      labId: input.labId,
      territoryCode: input.territoryCode ?? null,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      capacity: input.capacity,
    });
    await this.audit(staff, 'lab_slot.create', s.id, { capacity: input.capacity });
    return slotView(s, null);
  }

  async updateSlot(
    staff: Staff,
    id: string,
    ifMatch: number,
    input: { capacity?: number; active?: boolean; startsAt?: Date; endsAt?: Date },
  ) {
    const cur = await this.repo.slotById(id);
    if (cur === null) throw new NotFoundError('Pickup slot');
    if (!(await this.repo.updateSlot(id, ifMatch, input))) {
      const now = await this.repo.slotById(id);
      if (
        now !== null &&
        now.version === ifMatch &&
        input.capacity !== undefined &&
        input.capacity < now.booked
      )
        throw conflict('CAPACITY_BELOW_BOOKED', `${String(now.booked)} places are already booked`);
      throw versionConflict(now?.version ?? null);
    }
    await this.audit(staff, 'lab_slot.update', id, input);
    const after = await this.repo.slotById(id);
    if (after === null) throw new NotFoundError('Pickup slot');
    return slotView(after, null);
  }

  // ── private ──

  private async checkTestRefs(labId: string, categoryId: string) {
    const [lab, cat] = await Promise.all([
      this.repo.labById(labId),
      this.repo.categoryById(categoryId),
    ]);
    if (lab === null) throw invalid('body.labId', 'unknown lab');
    if (cat === null) throw invalid('body.categoryId', 'unknown category');
  }

  private checkConfig(template: string, config: unknown) {
    const c = (config ?? {}) as Record<string, unknown>;
    if (
      template === 'LIMIT_PASS_FAIL' &&
      (typeof c.limit !== 'number' || typeof c.unit !== 'string')
    )
      throw invalid('body.resultConfig', 'a limit test needs {limit, unit}');
  }

  private async audit(staff: Staff, action: string, targetId: string, after: unknown) {
    await this.deps.runInTransaction((tx) =>
      this.deps.auditService.record(tx, staffActor(staff), {
        action,
        targetType: 'lab_catalog',
        targetId,
        after,
      }),
    );
  }
}
