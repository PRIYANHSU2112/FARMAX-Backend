import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { verifyAdReceipt } from '../../adapters/media-receipt.js';
import type { VendorActor } from '../../middleware/guards.js';
import type { BrandKit } from '../advertisers/index.js';
import type { Actor } from '../audit/index.js';
import type { PricedCode } from '../placements/index.js';
import type { CreativeRow, Prisma, TermListQuery, TermRow } from './creatives.repository.js';
import {
  type CheckResult,
  LIMITS,
  type Layers,
  PLACEMENT_SIZES,
  RETURN_CODES,
  type Rendition,
  type ReviewTerm,
  TEMPLATES,
  precheck,
} from './creatives.rules.js';

type Deps = Pick<
  Cradle,
  | 'creativesRepository'
  | 'advertisersService'
  | 'bookingsService'
  | 'productClient'
  | 'auditService'
  | 'runInTransaction'
  | 'config'
>;

type Renditions = Partial<Record<PricedCode, Rendition>>;

export interface CreativeView {
  id: string;
  advertiserId: string;
  name: string;
  source: 'STUDIO' | 'UPLOAD';
  templateCode: string | null;
  format: 'IMAGE' | 'VIDEO';
  productId: string | null;
  variantId: string | null;
  layers: Layers;
  renditions: Renditions;
  precheck: CheckResult[];
  precheckAt: string | null;
  status: 'DRAFT' | 'READY';
  needsClinical: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCreativeInput {
  name: string;
  source: 'STUDIO' | 'UPLOAD';
  templateCode?: string;
  format: 'IMAGE' | 'VIDEO';
  productId?: string;
  variantId?: string;
  layers: Layers;
}

export interface UpdateCreativeInput {
  expectedVersion: number;
  name?: string;
  templateCode?: string | null;
  productId?: string | null;
  variantId?: string | null;
  layers?: Layers;
}

export interface RenditionsInput {
  expectedVersion: number;
  items?: { placementCode: PricedCode; receipt: string; posterReceipt?: string }[];
  remove?: PricedCode[];
}

export interface BrandKitInput {
  logoReceipt?: string;
  removeLogo?: boolean;
  colors: string[];
  fonts: string[];
}

export interface TermInput {
  kind: ReviewTerm['kind'];
  term: string;
  suggestion?: string;
  note?: string;
}

export const toCreativeView = (c: CreativeRow): CreativeView => ({
  ...c,
  layers: c.layers as unknown as Layers,
  renditions: c.renditions as unknown as Renditions,
  precheck: c.precheck as unknown as CheckResult[],
  precheckAt: c.precheckAt?.toISOString() ?? null,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

const toTermView = (t: TermRow) => ({ ...t, createdAt: t.createdAt.toISOString() });
const notFound = () => new NotFoundError('Creative');
const TERMS_TTL_MS = 60_000;

/**
 * Creative Studio (D-73 Phase 3): creatives with their text layers and one upload per placement
 * size, the eight prechecks run on every change (READY when all pass), and the review words the
 * checks use. A creative in review or running is frozen: the vendor makes a new one.
 */
export class CreativesService {
  private terms: { at: number; rows: ReviewTerm[] } | null = null;

  constructor(private readonly deps: Deps) {}

  /** Studio adoption (reports / insights features). */
  get reportReads(): Pick<Cradle['creativesRepository'], 'sourceCounts'> {
    return this.deps.creativesRepository;
  }

  templates() {
    return {
      templates: TEMPLATES,
      placements: Object.entries(PLACEMENT_SIZES).map(([code, size]) => ({
        placementCode: code,
        upload: size !== null,
        width: size?.width ?? null,
        height: size?.height ?? null,
        video: size?.video ?? false,
      })),
      limits: LIMITS,
      returnCodes: Object.entries(RETURN_CODES).map(([code, label]) => ({ code, label })),
    };
  }

  // ── Studio (vendor) ──

  brandKit(advertiserId: string): Promise<BrandKit | null> {
    return this.deps.advertisersService.brandKit(advertiserId);
  }

  /** Logo from an ad_creative image upload (receipt); colours and fonts as chosen. */
  async setBrandKit(vendor: VendorActor, input: BrandKitInput): Promise<BrandKit> {
    let logoUrl =
      input.removeLogo === true
        ? null
        : ((await this.brandKit(vendor.advertiserId))?.logoUrl ?? null);
    if (input.logoReceipt !== undefined) {
      const logo = verifyAdReceipt(
        input.logoReceipt,
        this.deps.config.INTERNAL_SERVICE_TOKEN,
        vendor.userId,
        'body.logoReceipt',
      );
      if (logo.kind !== 'image')
        throw new ValidationError([{ path: 'body.logoReceipt', message: 'must be an image' }]);
      logoUrl = logo.url;
    }
    const kit: BrandKit = { logoUrl, colors: input.colors, fonts: input.fonts };
    await this.deps.runInTransaction((tx) =>
      this.deps.advertisersService.setBrandKit(tx, vendor.advertiserId, kit),
    );
    return kit;
  }

  async list(advertiserId: string, page: { cursor?: string; limit: number }) {
    const result = await this.deps.creativesRepository.list(advertiserId, page);
    return { ...result, items: result.items.map(toCreativeView) };
  }

  async get(advertiserId: string, id: string): Promise<CreativeView> {
    const row = await this.deps.creativesRepository.find(id);
    if (row?.advertiserId !== advertiserId) throw notFound();
    return toCreativeView(row);
  }

  async create(vendor: VendorActor, input: CreateCreativeInput): Promise<CreativeView> {
    const product = await this.productOf(
      vendor.advertiserId,
      input.productId ?? null,
      input.variantId ?? null,
    );
    const check = precheck({
      format: input.format,
      layers: input.layers,
      renditions: {},
      terms: await this.reviewTerms(),
      product,
    });
    return this.deps.runInTransaction(async (tx) => {
      await this.deps.advertisersService.lockActive(tx, vendor.advertiserId);
      const row = await this.deps.creativesRepository.create(tx, {
        advertiserId: vendor.advertiserId,
        name: input.name,
        source: input.source,
        templateCode: input.templateCode ?? null,
        format: input.format,
        productId: input.productId ?? null,
        variantId: input.variantId ?? null,
        layers: input.layers as unknown as Prisma.InputJsonObject,
        precheck: check.results as unknown as Prisma.InputJsonArray,
        precheckAt: new Date(),
        status: check.passed ? 'READY' : 'DRAFT',
        needsClinical: check.needsClinical,
        createdBy: vendor.userId,
      });
      return toCreativeView(row);
    });
  }

  async update(vendor: VendorActor, id: string, input: UpdateCreativeInput): Promise<CreativeView> {
    const current = await this.get(vendor.advertiserId, id);
    const productId = input.productId === undefined ? current.productId : input.productId;
    const variantId = input.variantId === undefined ? current.variantId : input.variantId;
    const product = await this.productOf(vendor.advertiserId, productId, variantId);
    const layers = input.layers ?? current.layers;
    return this.edit(vendor, id, input.expectedVersion, product, () => ({
      data: {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.templateCode === undefined ? {} : { templateCode: input.templateCode }),
        productId,
        variantId,
        layers: layers as unknown as Prisma.InputJsonObject,
      },
      layers,
    }));
  }

  /** One signed media receipt per placement size (VIDEO: plus the poster image). */
  async setRenditions(
    vendor: VendorActor,
    id: string,
    input: RenditionsInput,
  ): Promise<CreativeView> {
    const current = await this.get(vendor.advertiserId, id);
    const secret = this.deps.config.INTERNAL_SERVICE_TOKEN;
    const added: Renditions = {};
    for (const [i, item] of (input.items ?? []).entries()) {
      const path = `body.items[${String(i)}]`;
      if (PLACEMENT_SIZES[item.placementCode] === null)
        throw new ValidationError([
          { path: `${path}.placementCode`, message: 'uses the catalogue product card (no upload)' },
        ]);
      const file = verifyAdReceipt(item.receipt, secret, vendor.userId, `${path}.receipt`);
      const wanted = current.format === 'IMAGE' ? 'image' : 'video';
      if (file.kind !== wanted || file.width === undefined || file.height === undefined)
        throw new ValidationError([
          {
            path: `${path}.receipt`,
            message: `must be ${wanted === 'image' ? 'an image' : 'an MP4'}`,
          },
        ]);
      const poster =
        item.posterReceipt === undefined
          ? undefined
          : verifyAdReceipt(item.posterReceipt, secret, vendor.userId, `${path}.posterReceipt`);
      if (poster !== undefined && (poster.kind !== 'image' || poster.width === undefined))
        throw new ValidationError([{ path: `${path}.posterReceipt`, message: 'must be an image' }]);
      added[item.placementCode] = {
        url: file.url,
        key: file.key,
        width: file.width,
        height: file.height,
        bytes: file.size,
        sha256: file.sha256,
        ...(file.durationSeconds === undefined ? {} : { durationSeconds: file.durationSeconds }),
        ...(poster === undefined
          ? {}
          : {
              poster: {
                url: poster.url,
                width: poster.width ?? 0,
                height: poster.height ?? 0,
                bytes: poster.size,
              },
            }),
      };
    }
    const product = await this.productOf(vendor.advertiserId, current.productId, current.variantId);
    return this.edit(vendor, id, input.expectedVersion, product, (row) => {
      const kept = Object.entries(row.renditions as unknown as Renditions).filter(
        ([code]) => !(input.remove ?? []).includes(code as PricedCode),
      );
      const renditions: Renditions = { ...Object.fromEntries(kept), ...added };
      return {
        data: { renditions: renditions as unknown as Prisma.InputJsonObject },
        layers: row.layers as unknown as Layers,
        renditions,
      };
    });
  }

  /** Re-runs the prechecks with today's review words (stored unless the creative is frozen). */
  async runPrecheck(vendor: VendorActor, id: string): Promise<CreativeView> {
    const current = await this.get(vendor.advertiserId, id);
    const product = await this.productOf(vendor.advertiserId, current.productId, current.variantId);
    const check = precheck({ ...current, terms: await this.reviewTerms(), product });
    return this.deps.runInTransaction(async (tx) => {
      if (await this.deps.bookingsService.creativeLocked(tx, id))
        return { ...current, precheck: check.results, needsClinical: check.needsClinical };
      const row = await this.deps.creativesRepository.lock(tx, id, 'UPDATE');
      if (row === null) throw notFound();
      return toCreativeView(await this.store(tx, id, check, vendor.userId, {}));
    });
  }

  private async edit(
    vendor: VendorActor,
    id: string,
    expectedVersion: number,
    product: { rx: boolean } | null,
    change: (row: CreativeRow) => {
      data: Prisma.AdCreativeUncheckedUpdateInput;
      layers: Layers;
      renditions?: Renditions;
    },
  ): Promise<CreativeView> {
    const terms = await this.reviewTerms();
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.creativesRepository.lock(tx, id, 'UPDATE');
      if (row?.advertiserId !== vendor.advertiserId) throw notFound();
      if (row.version !== expectedVersion)
        throw new ConflictError('Changed meanwhile; reload and try again', {
          details: { reason: 'VERSION_CONFLICT', version: row.version },
        });
      if (await this.deps.bookingsService.creativeLocked(tx, id))
        throw new ConflictError('This creative is in review or running: make a new one', {
          details: { reason: 'CREATIVE_IN_USE' },
        });
      const next = change(row);
      const check = precheck({
        format: row.format,
        layers: next.layers,
        renditions: next.renditions ?? (row.renditions as unknown as Renditions),
        terms,
        product,
      });
      return toCreativeView(await this.store(tx, id, check, vendor.userId, next.data));
    });
  }

  private store(
    tx: Tx,
    id: string,
    check: ReturnType<typeof precheck>,
    userId: string,
    data: Prisma.AdCreativeUncheckedUpdateInput,
  ): Promise<CreativeRow> {
    return this.deps.creativesRepository.update(tx, id, {
      ...data,
      precheck: check.results as unknown as Prisma.InputJsonArray,
      precheckAt: new Date(),
      status: check.passed ? 'READY' : 'DRAFT',
      needsClinical: check.needsClinical,
      updatedBy: userId,
    });
  }

  /** The advertised pack must be a PUBLISHED product of the advertiser's brands. */
  private async productOf(
    advertiserId: string,
    productId: string | null,
    variantId: string | null,
  ): Promise<{ rx: boolean } | null> {
    if (productId === null) {
      if (variantId !== null)
        throw new ValidationError([{ path: 'body.productId', message: 'is required with a pack' }]);
      return null;
    }
    const advertiser = await this.deps.advertisersService.get(advertiserId);
    const found =
      advertiser.brandIds.length === 0
        ? undefined
        : (
            await this.deps.productClient.brandProducts(advertiser.brandIds, { limit: 1 }, [
              productId,
            ])
          ).items[0];
    if (found === undefined)
      throw new ValidationError([
        { path: 'body.productId', message: 'is not a published product of your brands' },
      ]);
    if (variantId !== null && !found.variants.some((v) => v.id === variantId))
      throw new ValidationError([{ path: 'body.variantId', message: 'is not a pack of it' }]);
    return { rx: found.isPrescriptionRequired };
  }

  // ── For bookings ──

  /** The creative a booking sends to review, locked FOR SHARE (edits wait for the booking). */
  lockForReview(tx: Tx, id: string): Promise<CreativeRow | null> {
    return this.deps.creativesRepository.lock(tx, id, 'SHARE');
  }

  async media(ids: readonly string[], tx?: Tx) {
    const rows = await this.deps.creativesRepository.media(ids, tx);
    return rows.map((r) => ({ ...r, renditions: r.renditions as unknown as Renditions }));
  }

  find(id: string): Promise<CreativeRow | null> {
    return this.deps.creativesRepository.find(id);
  }

  /** What stops this creative from running on the booking (empty = fine). */
  problemsFor(
    c: CreativeRow | null,
    b: {
      advertiserId: string;
      placementCode: PricedCode | 'P7_MESSAGING' | null;
      variantId: string | null;
    },
  ): string[] {
    if (c?.advertiserId !== b.advertiserId) return ['NO_CREATIVE'];
    const out: string[] = [];
    if (c.status !== 'READY') out.push('CREATIVE_NOT_READY');
    const code = b.placementCode;
    if (code !== null && code !== 'P7_MESSAGING' && PLACEMENT_SIZES[code] !== null) {
      const renditions = c.renditions as unknown as Renditions;
      if (renditions[code] === undefined) out.push('CREATIVE_SIZE_MISSING');
    }
    if (b.variantId !== null && c.variantId !== b.variantId) out.push('CREATIVE_PRODUCT_MISMATCH');
    return out;
  }

  /** Claim check for the reviewer: claim words found and their label-safe wording. */
  async claimCheck(c: CreativeRow | null) {
    if (c === null) return { claims: [], diseaseTerms: [], banned: [] };
    const results = precheck({
      format: c.format,
      layers: c.layers as unknown as Layers,
      renditions: {},
      terms: await this.reviewTerms(),
      product: null,
    }).results;
    const of = (check: CheckResult['check']) =>
      results.find((r) => r.check === check)?.matches ?? [];
    return {
      claims: of('PROHIBITED_CLAIMS'),
      diseaseTerms: of('RX_FLAG'),
      banned: of('BANNED_WORDS'),
    };
  }

  // ── Review words (admin) ──

  async reviewTerms(): Promise<ReviewTerm[]> {
    if (this.terms !== null && Date.now() - this.terms.at < TERMS_TTL_MS) return this.terms.rows;
    const rows = await this.deps.creativesRepository.allTerms();
    this.terms = { at: Date.now(), rows };
    return rows;
  }

  async listTerms(query: TermListQuery): Promise<Paginated<ReturnType<typeof toTermView>>> {
    const result = await this.deps.creativesRepository.listTerms(query);
    return { ...result, items: result.items.map(toTermView) };
  }

  async createTerm(actor: Actor, input: TermInput) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const created = await this.deps.creativesRepository.createTerm(tx, {
        kind: input.kind,
        term: input.term.trim().toLowerCase(),
        suggestion: input.kind === 'PROHIBITED_CLAIM' ? (input.suggestion ?? null) : null,
        note: input.note ?? null,
        createdBy: actor.userId,
      });
      await this.deps.auditService.record(tx, actor, {
        action: 'review_term.created',
        targetType: 'review_term',
        targetId: created.id,
        after: toTermView(created),
      });
      return created;
    });
    this.terms = null;
    return toTermView(row);
  }

  async deleteTerm(actor: Actor, id: string, reason: string): Promise<void> {
    await this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.creativesRepository.findTerm(id, tx);
      if (row === null) throw new NotFoundError('Review word');
      await this.deps.creativesRepository.deleteTerm(tx, id);
      await this.deps.auditService.record(tx, actor, {
        action: 'review_term.deleted',
        targetType: 'review_term',
        targetId: id,
        before: toTermView(row),
        reason,
      });
    });
    this.terms = null;
  }
}
