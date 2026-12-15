import { ConflictError, NotFoundError, ValidationError } from '@farmx/common/errors';
import { toGstStateCode } from '@farmx/common/gst';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, toDateColumn } from '../../adapters/clock.js';
import { rupees } from '../../adapters/money.js';
import type { Actor } from '../audit/index.js';
import type { AdvertiserRow, Prisma } from './advertisers.repository.js';
import type {
  AdvertiserListQuery,
  AdvertiserView,
  BillingAddress,
  BrandKit,
  CreateAdvertiserInput,
  Licence,
  UpdateAdvertiserInput,
} from './advertisers.types.js';

type StaffActor = Actor & { userId: string };

/** D-79: what vendor-service owns on a linked advertiser. */
export const VENDOR_OWNED_FIELDS = ['legalName', 'gstin', 'stateCode', 'licences', 'kycVerified'] as const;

const toView = (row: AdvertiserRow): AdvertiserView => ({
  ...row,
  licenceValidity: row.licenceValidity as Record<string, string | null> | null,
  lockedFields: row.vendorId === null ? [] : [...VENDOR_OWNED_FIELDS],
  billingAddress: row.billingAddress as unknown as BillingAddress,
  licences: row.licences as unknown as Licence[],
  licenceValidUntil: row.licenceValidUntil === null ? null : fromDateColumn(row.licenceValidUntil),
  kycVerifiedAt: row.kycVerifiedAt?.toISOString() ?? null,
  launchPartnerUntil:
    row.launchPartnerUntil === null ? null : fromDateColumn(row.launchPartnerUntil),
  closedAt: row.closedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** "AP" / "37" → "37"; a GSTIN must belong to that state (its first two digits). */
function taxIdentity(
  gstin: string | null,
  stateCode: string,
): { gstin: string | null; stateCode: string } {
  const code = toGstStateCode(stateCode);
  if (code === null)
    throw new ValidationError([{ path: 'body.stateCode', message: 'is not an Indian GST state' }]);
  if (gstin !== null && !gstin.startsWith(code))
    throw new ValidationError([
      { path: 'body.gstin', message: `belongs to state ${gstin.slice(0, 2)}, not ${code}` },
    ]);
  return { gstin, stateCode: code };
}

/** Earliest licence expiry (the serving condition "licences valid"); null when none on file. */
const licenceValidUntil = (licences: Licence[]): Date | null => {
  const earliest = licences.map((l) => l.expiresOn).sort()[0];
  return earliest === undefined ? null : toDateColumn(earliest);
};

const dayOrNull = (day: string | null | undefined) =>
  day === undefined ? undefined : day === null ? null : toDateColumn(day);

/** What the audit keeps (no addresses beyond what the invoice prints anyway). */
const auditOf = (v: AdvertiserView) => ({
  name: v.name,
  legalName: v.legalName,
  gstin: v.gstin,
  stateCode: v.stateCode,
  billingAddress: v.billingAddress,
  licences: v.licences,
  brandIds: v.brandIds,
  launchPartnerUntil: v.launchPartnerUntil,
  kycVerifiedAt: v.kycVerifiedAt,
  status: v.status,
  statusReason: v.statusReason,
});

/**
 * Advertiser profiles (user choice: no vendor master). The id IS the auth VENDOR scope id: staff
 * create the profile, then grant a VENDOR-audience role scoped to this id in Staff & Roles.
 */
export class AdvertisersService {
  private readonly repo: Cradle['advertisersRepository'];
  private readonly auditService: Cradle['auditService'];
  private readonly runInTransaction: Cradle['runInTransaction'];

  /** Lazy (closing reads bookings, money requests, payments and the wallet). */
  private readonly deps: Pick<
    Cradle,
    'bookingsService' | 'adjustmentsService' | 'paymentsService' | 'walletService'
  >;

  constructor(
    deps: Pick<
      Cradle,
      | 'advertisersRepository'
      | 'auditService'
      | 'runInTransaction'
      | 'bookingsService'
      | 'adjustmentsService'
      | 'paymentsService'
      | 'walletService'
    >,
  ) {
    this.deps = deps;
    this.repo = deps.advertisersRepository;
    this.auditService = deps.auditService;
    this.runInTransaction = deps.runInTransaction;
  }

  async list(query: AdvertiserListQuery): Promise<Paginated<AdvertiserView>> {
    const page = await this.repo.list(query);
    return { ...page, items: page.items.map(toView) };
  }

  async get(id: string): Promise<AdvertiserView> {
    const row = await this.repo.find(id);
    if (row === null) throw new NotFoundError('Advertiser');
    return toView(row);
  }

  /**
   * The advertiser of a vendor write, locked FOR SHARE (closing waits for this transaction).
   * Not ACTIVE → 409 ADVERTISER_SUSPENDED / ADVERTISER_CLOSED.
   */
  async lockActive(tx: Tx, id: string): Promise<AdvertiserView> {
    const row = await this.repo.lockShared(tx, id);
    if (row === null) throw new NotFoundError('Advertiser');
    if (row.status !== 'ACTIVE')
      throw new ConflictError(
        row.status === 'CLOSED' ? 'This advertiser is closed' : 'This advertiser is suspended',
        { details: { reason: `ADVERTISER_${row.status}` } },
      );
    return toView(row);
  }

  /** Trade names by id (lists that show the advertiser; at most a page of ids). */
  licencesDue(days: readonly string[]) {
    return this.repo.licencesDue(days);
  }

  async namesOf(ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    return new Map((await this.repo.names(unique)).map((a) => [a.id, a.name]));
  }

  /** Studio brand kit (logo, colours, fonts); null until the vendor saves one. */
  async brandKit(id: string): Promise<BrandKit | null> {
    return (await this.repo.brandKit(id)) as unknown as BrandKit | null;
  }

  async setBrandKit(tx: Tx, id: string, kit: BrandKit): Promise<void> {
    await this.lockActive(tx, id);
    await this.repo.setBrandKit(tx, id, kit as unknown as Prisma.InputJsonObject);
  }

  async create(actor: StaffActor, input: CreateAdvertiserInput): Promise<AdvertiserView> {
    const tax = taxIdentity(input.gstin ?? null, input.stateCode);
    return this.runInTransaction(async (tx) => {
      const row = await this.repo.create(tx, {
        name: input.name,
        legalName: input.legalName,
        ...tax,
        billingAddress: input.billingAddress,
        licences: input.licences,
        licenceValidUntil: licenceValidUntil(input.licences),
        brandIds: input.brandIds,
        launchPartnerUntil: dayOrNull(input.launchPartnerUntil) ?? null,
        ...(input.kycVerified === true
          ? { kycVerifiedAt: new Date(), kycVerifiedBy: actor.userId }
          : {}),
        createdBy: actor.userId,
      });
      const view = toView(row);
      await this.auditService.record(tx, actor, {
        action: 'advertiser.created',
        targetType: 'advertiser',
        targetId: row.id,
        after: auditOf(view),
      });
      return view;
    });
  }

  async update(
    actor: StaffActor,
    id: string,
    input: UpdateAdvertiserInput,
  ): Promise<AdvertiserView> {
    return this.runInTransaction(async (tx) => {
      const current = await this.repo.find(id, tx);
      if (current === null) throw new NotFoundError('Advertiser');
      if (current.status === 'CLOSED')
        throw new ConflictError('This advertiser is closed', { details: { reason: 'CLOSED' } });
      if (current.vendorId !== null) {
        const owned = VENDOR_OWNED_FIELDS.filter((f) => input[f] !== undefined);
        if (owned.length > 0)
          throw new ConflictError('These fields are managed in the vendor profile', {
            details: { reason: 'OWNED_BY_VENDOR_SERVICE', fields: owned },
          });
      }
      const before = toView(current);
      const tax =
        input.gstin !== undefined || input.stateCode !== undefined
          ? taxIdentity(
              input.gstin === undefined ? before.gstin : input.gstin,
              input.stateCode ?? before.stateCode,
            )
          : {};
      const kyc =
        input.kycVerified === undefined
          ? {}
          : input.kycVerified
            ? { kycVerifiedAt: new Date(), kycVerifiedBy: actor.userId }
            : { kycVerifiedAt: null, kycVerifiedBy: null };
      const changed = await this.repo.update(tx, id, input.expectedVersion, {
        name: input.name,
        legalName: input.legalName,
        ...tax,
        billingAddress: input.billingAddress,
        ...(input.licences === undefined
          ? {}
          : { licences: input.licences, licenceValidUntil: licenceValidUntil(input.licences) }),
        brandIds: input.brandIds,
        launchPartnerUntil: dayOrNull(input.launchPartnerUntil),
        ...kyc,
        status: input.status,
        ...(input.status === 'CLOSED' ? { closedAt: new Date() } : {}),
        // A status step without its own note shows the reason; back to ACTIVE clears it.
        statusReason:
          input.statusReason !== undefined
            ? input.statusReason
            : input.status === undefined
              ? undefined
              : input.status === 'ACTIVE'
                ? null
                : input.reason,
      });
      if (!changed)
        throw new ConflictError('Changed by someone else; reload and try again', {
          details: { reason: 'VERSION_CONFLICT', currentVersion: current.version },
        });
      // The UPDATE above holds the row: vendor writes (FOR SHARE) have finished or now wait.
      if (input.status === 'CLOSED') await this.closeMoney(tx, id, actor);
      const updated = await this.repo.find(id, tx);
      if (updated === null) throw new NotFoundError('Advertiser');
      const after = toView(updated);
      await this.auditService.record(tx, actor, {
        action: 'advertiser.updated',
        targetType: 'advertiser',
        targetId: id,
        before: auditOf(before),
        after: auditOf(after),
        reason: input.reason,
      });
      return after;
    });
  }

  /**
   * Closing (D-73): nothing may still move money (open booking, money request waiting or an
   * approved wallet refund unpaid, pending payment, refund awaiting its outcome) and the cash must
   * be 0 (refund it first). The bonus is forfeited and the wallet closed in this transaction.
   */
  private async closeMoney(tx: Tx, id: string, actor: StaffActor): Promise<void> {
    const { bookingsService, adjustmentsService, paymentsService, walletService } = this.deps;
    const openBookings = await bookingsService.countOpen(tx, id);
    const moneyRequests = await adjustmentsService.countOpen(tx, id);
    const { payments, refunds } = await paymentsService.countOpen(tx, id);
    const wallet = await walletService.lock(tx, id);
    if (openBookings + moneyRequests + payments + refunds > 0 || wallet.cashPaise > 0n)
      throw new ConflictError('Settle these before closing the advertiser', {
        details: {
          reason: 'OPEN_ITEMS',
          openBookings,
          moneyRequests,
          pendingPayments: payments,
          pendingRefunds: refunds,
          walletCash: rupees(wallet.cashPaise),
        },
      });
    await walletService.post(
      tx,
      id,
      [
        {
          bucket: 'BONUS',
          kind: 'BONUS_FORFEITED',
          amountPaise: -wallet.bonusPaise,
          entryKey: `forfeit:${id}`,
          reason: 'ADVERTISER_CLOSED',
          createdBy: actor.userId,
        },
      ],
      { closedAt: new Date() },
    );
  }
}
