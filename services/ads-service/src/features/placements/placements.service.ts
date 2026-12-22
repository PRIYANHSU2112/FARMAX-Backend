import { isSuperAdmin } from '@farmx/common/auth';
import { ConflictError, ForbiddenError, NotFoundError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import { adsKeys } from '@farmx/infra/redis';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, toDateColumn } from '../../adapters/clock.js';
import type { Actor } from '../audit/index.js';
import type { PlacementChanges, PlacementRow, RateCardRow } from './placements.repository.js';
import type {
  DecideRateCardInput,
  PlacementCode,
  PlacementView,
  ProposeRateCardInput,
  RateCardConfig,
  RateCardListQuery,
  RateCardView,
  UpdatePlacementInput,
  UpdateRateCardInput,
} from './placements.types.js';

type StaffActor = Actor & { userId: string };

/** The card that prices quotes today. */
export interface CardInForce {
  id: string;
  revision: number;
  effectiveFrom: string;
  config: RateCardConfig;
}

/** Cached per IST day; a new approval deletes it, so it is stale ≤ 60 s at worst. */
const CARD_TTL_SECONDS = 60;

const versionConflict = (currentVersion: number) =>
  new ConflictError('Changed by someone else; reload and try again', {
    details: { reason: 'VERSION_CONFLICT', currentVersion },
  });

const effectiveFromPast = () =>
  new ConflictError('effectiveFrom must be today or later (India time)', {
    details: { reason: 'EFFECTIVE_FROM_PAST' },
  });

const toPlacementView = (row: PlacementRow, config: RateCardConfig | null): PlacementView => {
  const price = row.code === 'P7_MESSAGING' ? undefined : config?.placements[row.code];
  return {
    ...row,
    baseFare: price === undefined ? null : price.baseFareRupees.toFixed(2),
    capacityPerDay: price?.capacity ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
};

const toRateCardView = (row: RateCardRow, inForceId: string | undefined): RateCardView => ({
  ...row,
  inForce: row.id === inForceId,
  effectiveFrom: fromDateColumn(row.effectiveFrom),
  decidedAt: row.decidedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** What an audit row keeps of a card (the whole price list: it is what got approved). */
const cardAudit = (row: RateCardRow) => ({
  revision: row.revision,
  status: row.status,
  effectiveFrom: fromDateColumn(row.effectiveFrom),
  note: row.note,
  config: row.config,
});

/** Placements and the versioned rate card (FR-ADS-17). Approval needs a second person. */
export class PlacementsService {
  private readonly repo: Cradle['placementsRepository'];
  private readonly auditService: Cradle['auditService'];
  private readonly runInTransaction: Cradle['runInTransaction'];
  private readonly redis: Cradle['redis'];
  private readonly logger: Cradle['logger'];

  constructor(
    deps: Pick<
      Cradle,
      'placementsRepository' | 'auditService' | 'runInTransaction' | 'redis' | 'logger'
    >,
  ) {
    this.repo = deps.placementsRepository;
    this.auditService = deps.auditService;
    this.runInTransaction = deps.runInTransaction;
    this.redis = deps.redis;
    this.logger = deps.logger;
  }

  async listPlacements(): Promise<PlacementView[]> {
    const [rows, card] = await Promise.all([this.repo.listPlacements(), this.cardInForce()]);
    return rows.map((row) => toPlacementView(row, card?.config ?? null));
  }

  async updatePlacement(
    actor: StaffActor,
    code: PlacementCode,
    input: UpdatePlacementInput,
  ): Promise<PlacementView> {
    const row = await this.runInTransaction(async (tx) => {
      const before = await this.repo.findPlacement(tx, code);
      if (before === null) throw new NotFoundError('Placement');
      if (before.status === 'LATER')
        throw new ConflictError('This placement belongs to a later release', {
          details: { reason: 'PLACEMENT_LATER' },
        });
      const data: PlacementChanges = {
        name: input.name,
        description: input.description,
        status: input.status,
        // A pause without its own note shows the reason; back to ACTIVE clears it.
        statusReason:
          input.statusReason !== undefined
            ? input.statusReason
            : input.status === undefined
              ? undefined
              : input.status === 'ACTIVE'
                ? null
                : input.reason.slice(0, 300),
        updatedBy: actor.userId,
      };
      if (!(await this.repo.updatePlacement(tx, code, input.expectedVersion, data)))
        throw versionConflict(before.version);
      const after = await this.repo.findPlacement(tx, code);
      if (after === null) throw new NotFoundError('Placement');
      const audit = ({ name, description, status, statusReason }: PlacementRow) => ({
        name,
        description,
        status,
        statusReason,
      });
      await this.auditService.record(tx, actor, {
        action: 'placement.updated',
        targetType: 'placement',
        targetId: code,
        before: audit(before),
        after: audit(after),
        reason: input.reason,
      });
      return after;
    });
    return toPlacementView(row, (await this.cardInForce())?.config ?? null);
  }

  /** The card in force today (IST); null only before the first approval. */
  async cardInForce(): Promise<CardInForce | null> {
    const today = istDay();
    try {
      const raw = await this.redis.get(adsKeys.rateCard());
      if (raw !== null) {
        const cached = JSON.parse(raw) as { day: string; card: CardInForce | null };
        if (cached.day === today) return cached.card;
      }
    } catch (err) {
      this.logger.warn({ err }, 'rate card cache unavailable; reading the database');
    }
    const row = await this.repo.cardInForce(toDateColumn(today));
    const card =
      row === null
        ? null
        : {
            id: row.id,
            revision: row.revision,
            effectiveFrom: fromDateColumn(row.effectiveFrom),
            config: row.config,
          };
    await this.redis
      .set(adsKeys.rateCard(), JSON.stringify({ day: today, card }), 'EX', CARD_TTL_SECONDS)
      .catch(() => undefined);
    return card;
  }

  async listRateCards(query: RateCardListQuery): Promise<Paginated<RateCardView>> {
    const [page, card] = await Promise.all([this.repo.listCards(query), this.cardInForce()]);
    return { ...page, items: page.items.map((row) => toRateCardView(row, card?.id)) };
  }

  async getRateCard(id: string): Promise<RateCardView> {
    const [row, card] = await Promise.all([this.repo.findCard(id), this.cardInForce()]);
    if (row === null) throw new NotFoundError('Rate card');
    return toRateCardView(row, card?.id);
  }

  async proposeRateCard(actor: StaffActor, input: ProposeRateCardInput): Promise<RateCardView> {
    if (input.effectiveFrom < istDay()) throw effectiveFromPast();
    const row = await this.runInTransaction(async (tx) => {
      const card = await this.repo.createCard(tx, {
        revision: await this.repo.nextRevision(tx),
        effectiveFrom: toDateColumn(input.effectiveFrom),
        config: input.config,
        note: input.note,
        proposedBy: actor.userId,
        updatedBy: actor.userId,
      });
      await this.auditService.record(tx, actor, {
        action: 'rate_card.proposed',
        targetType: 'rate_card',
        targetId: card.id,
        after: cardAudit(card),
      });
      return card;
    });
    return toRateCardView(row, (await this.cardInForce())?.id);
  }

  async updateRateCard(
    actor: StaffActor,
    id: string,
    input: UpdateRateCardInput,
  ): Promise<RateCardView> {
    if (input.effectiveFrom !== undefined && input.effectiveFrom < istDay())
      throw effectiveFromPast();
    const row = await this.runInTransaction(async (tx) => {
      const before = await this.loadPending(tx, id, input.expectedVersion);
      const changed = await this.repo.updatePendingCard(tx, id, input.expectedVersion, {
        effectiveFrom:
          input.effectiveFrom === undefined ? undefined : toDateColumn(input.effectiveFrom),
        config: input.config,
        note: input.note,
        updatedBy: actor.userId,
      });
      if (!changed) throw versionConflict(before.version);
      const after = await this.mustFind(tx, id);
      await this.auditService.record(tx, actor, {
        action: 'rate_card.updated',
        targetType: 'rate_card',
        targetId: id,
        before: cardAudit(before),
        after: cardAudit(after),
      });
      return after;
    });
    return toRateCardView(row, (await this.cardInForce())?.id);
  }

  /** Super Admin decision; never by the person who proposed or last edited the card. */
  async decideRateCard(
    actor: StaffActor,
    id: string,
    decision: 'APPROVED' | 'REJECTED',
    input: DecideRateCardInput,
  ): Promise<RateCardView> {
    const row = await this.runInTransaction(async (tx) => {
      const before = await this.loadPending(tx, id, input.expectedVersion);
      if (!isSuperAdmin(actor) && (before.proposedBy === actor.userId || before.updatedBy === actor.userId))
        throw new ForbiddenError('Someone who did not propose or edit this card must decide it', {
          details: { reason: 'SAME_PERSON' },
        });
      if (decision === 'APPROVED' && fromDateColumn(before.effectiveFrom) < istDay())
        throw effectiveFromPast();
      const changed = await this.repo.updatePendingCard(tx, id, input.expectedVersion, {
        status: decision,
        decidedBy: actor.userId,
        decidedAt: new Date(),
        decisionReason: input.reason ?? null,
      });
      if (!changed) throw versionConflict(before.version);
      const after = await this.mustFind(tx, id);
      await this.auditService.record(tx, actor, {
        action: decision === 'APPROVED' ? 'rate_card.approved' : 'rate_card.rejected',
        targetType: 'rate_card',
        targetId: id,
        before: { status: before.status },
        after: { status: after.status },
        reason: input.reason ?? null,
      });
      return after;
    });
    if (decision === 'APPROVED')
      await this.redis.del(adsKeys.rateCard()).catch((err: unknown) => {
        this.logger.warn({ err }, 'rate card cache not cleared; it expires within 60 s');
      });
    return toRateCardView(row, (await this.cardInForce())?.id);
  }

  /** Ad Ops takes a pending card back before a decision. */
  async withdrawRateCard(
    actor: StaffActor,
    id: string,
    input: DecideRateCardInput,
  ): Promise<RateCardView> {
    const row = await this.runInTransaction(async (tx) => {
      const before = await this.loadPending(tx, id, input.expectedVersion);
      const changed = await this.repo.updatePendingCard(tx, id, input.expectedVersion, {
        status: 'WITHDRAWN',
        updatedBy: actor.userId,
        decidedAt: new Date(),
        decisionReason: input.reason ?? null,
      });
      if (!changed) throw versionConflict(before.version);
      await this.auditService.record(tx, actor, {
        action: 'rate_card.withdrawn',
        targetType: 'rate_card',
        targetId: id,
        before: { status: before.status },
        after: { status: 'WITHDRAWN' },
        reason: input.reason ?? null,
      });
      return this.mustFind(tx, id);
    });
    return toRateCardView(row, (await this.cardInForce())?.id);
  }

  private async loadPending(tx: Tx, id: string, expectedVersion: number): Promise<RateCardRow> {
    const row = await this.mustFind(tx, id);
    if (row.status !== 'PENDING_APPROVAL')
      throw new ConflictError(`This rate card is already ${row.status}`, {
        details: { reason: 'NOT_PENDING', status: row.status },
      });
    if (row.version !== expectedVersion) throw versionConflict(row.version);
    return row;
  }

  private async mustFind(tx: Tx, id: string): Promise<RateCardRow> {
    const row = await this.repo.findCard(id, tx);
    if (row === null) throw new NotFoundError('Rate card');
    return row;
  }
}
