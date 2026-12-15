import { type Tx, cursorArgs } from '@farmx/database';
import { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

export type ProfileRow = Prisma.VndProfileGetPayload<object>;
export type LicenceRow = Prisma.VndLicenceGetPayload<object>;

export interface LicenceQuery {
  vendorId?: string;
  status?: string;
  type?: string;
  /** YYYY-MM-DD */
  expiringBefore?: string;
  cursor?: string;
  limit: number;
}

export interface ProfileListQuery {
  q?: string;
  status?: string;
  kycStatus?: string;
  cursor?: string;
  limit: number;
}

/** vendor_profiles, vendor_licences (coverage reads), vendor_document_types, vendor_reason_codes. */
export class ProfilesRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  private get db() {
    return this.deps.db;
  }

  /** ACTIVE vendors in id order (monthly registry tasks). */
  activeIds(after: string | undefined, take: number) {
    return this.db.vndProfile.findMany({
      where: { status: 'ACTIVE', ...(after === undefined ? {} : { id: { gt: after } }) },
      orderBy: { id: 'asc' },
      take,
      select: { id: true, tradeName: true },
    });
  }

  find(id: string, tx?: Tx): Promise<ProfileRow | null> {
    return (tx ?? this.db).vndProfile.findUnique({ where: { id } });
  }

  /** Row lock (FOR UPDATE) in the caller's transaction; false = no such profile. */
  async lock(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<unknown[]>(Prisma.sql`SELECT 1 FROM "vendor_profiles" WHERE "id" = ${id}::uuid FOR UPDATE`);
    return rows.length > 0;
  }

  /** Light row for the vendor guard (status only). */
  scope(id: string) {
    return this.db.vndProfile.findUnique({ where: { id }, select: { id: true, status: true, tradeName: true } });
  }

  list(q: ProfileListQuery) {
    const text = q.q?.trim();
    return this.db.vndProfile.findMany({
      where: {
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.kycStatus === undefined ? {} : { kycStatus: q.kycStatus }),
        ...(text === undefined || text === ''
          ? {}
          : {
              OR: [
                { tradeName: { contains: text, mode: 'insensitive' } },
                { legalName: { contains: text, mode: 'insensitive' } },
                { code: { equals: text.toUpperCase() } },
                { gstin: { equals: text.toUpperCase() } },
              ],
            }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  create(tx: Tx, data: Prisma.VndProfileUncheckedCreateInput): Promise<ProfileRow> {
    return tx.vndProfile.create({ data });
  }

  /** Update + version bump (the snapshot version every inbox compares). */
  update(tx: Tx, id: string, data: Prisma.VndProfileUncheckedUpdateInput): Promise<ProfileRow> {
    return tx.vndProfile.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  byGstins(gstins: readonly string[], tx?: Tx) {
    return (tx ?? this.db).vndProfile.findMany({
      where: { OR: [{ gstin: { in: [...gstins] } }, { legacyGstin: { in: [...gstins] } }] },
      select: { id: true, gstin: true, legacyGstin: true },
    });
  }

  verifiedLicences(tx: Tx, vendorId: string) {
    return tx.vndLicence.findMany({
      where: { vendorId, status: 'VERIFIED' },
      select: { id: true, type: true, number: true, categoryIds: true, validFrom: true, expiresOn: true, status: true },
      orderBy: { expiresOn: 'asc' },
    });
  }

  // ── D-79 P4 licence centre ──

  licence(id: string, tx?: Tx): Promise<LicenceRow | null> {
    return (tx ?? this.db).vndLicence.findUnique({ where: { id } });
  }

  async lockLicence(tx: Tx, id: string): Promise<LicenceRow | null> {
    await tx.$queryRaw(Prisma.sql`SELECT 1 FROM "vendor_licences" WHERE "id" = ${id}::uuid FOR UPDATE`);
    return tx.vndLicence.findUnique({ where: { id } });
  }

  addLicence(tx: Tx, data: Prisma.VndLicenceUncheckedCreateInput): Promise<LicenceRow> {
    return tx.vndLicence.create({ data });
  }

  updateLicence(tx: Tx, id: string, data: Prisma.VndLicenceUncheckedUpdateInput): Promise<LicenceRow> {
    return tx.vndLicence.update({ where: { id }, data: { ...data, version: { increment: 1 } } });
  }

  licences(q: LicenceQuery): Promise<LicenceRow[]> {
    return this.db.vndLicence.findMany({
      where: {
        ...(q.vendorId === undefined ? {} : { vendorId: q.vendorId }),
        ...(q.status === undefined ? {} : { status: q.status }),
        ...(q.type === undefined ? {} : { type: q.type }),
        ...(q.expiringBefore === undefined ? {} : { expiresOn: { lte: new Date(`${q.expiringBefore}T00:00:00Z`) } }),
      },
      orderBy: { id: 'desc' },
      ...cursorArgs(q),
    });
  }

  /** A vendor's licences that are not superseded (≤ 200), soonest expiry first. */
  vendorLicences(vendorId: string): Promise<LicenceRow[]> {
    return this.db.vndLicence.findMany({ where: { vendorId, status: { not: 'SUPERSEDED' } }, orderBy: [{ expiresOn: 'asc' }, { id: 'asc' }], take: 200 });
  }

  /** An open renewal of this licence (one at a time). */
  pendingRenewal(tx: Tx, renewsId: string) {
    return tx.vndLicence.findFirst({ where: { renewsId, status: 'PENDING_VERIFY' }, select: { id: true } });
  }

  /** VERIFIED licences expiring by `until` (reminder job, 1 000 a pass). */
  expiringVerified(until: Date) {
    return this.db.vndLicence.findMany({
      where: { status: 'VERIFIED', expiresOn: { lte: until } },
      select: { id: true, vendorId: true, type: true, number: true, expiresOn: true, remindedBand: true },
      take: 1000,
    });
  }

  /** Reminder band, set once per band (parallel runs send nothing twice). */
  async markLicenceBand(tx: Tx, id: string, band: string, last: string | null): Promise<boolean> {
    const r = await tx.vndLicence.updateMany({ where: { id, status: 'VERIFIED', remindedBand: last }, data: { remindedBand: band } });
    return r.count > 0;
  }

  documentTypes(kind?: string) {
    return this.db.vndDocumentType.findMany({
      where: { active: true, ...(kind === undefined ? {} : { kind }) },
      orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }],
    });
  }

  allDocumentTypes() {
    return this.db.vndDocumentType.findMany({ orderBy: [{ kind: 'asc' }, { sortOrder: 'asc' }] });
  }

  upsertDocumentType(tx: Tx, key: string, data: Omit<Prisma.VndDocumentTypeUncheckedCreateInput, 'key'>) {
    return tx.vndDocumentType.upsert({ where: { key }, create: { key, ...data }, update: data });
  }

  reasonCodes(type?: string) {
    return this.db.vndReasonCode.findMany({
      where: { active: true, ...(type === undefined ? {} : { type }) },
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }],
    });
  }

  upsertReasonCode(tx: Tx, type: string, code: string, data: { label: string; active: boolean; sortOrder: number }) {
    return tx.vndReasonCode.upsert({ where: { type_code: { type, code } }, create: { type, code, ...data }, update: data });
  }

  /** Profiles whose coverage was computed before `day` (daily recompute, keyset). */
  staleCoverage(day: Date, after: string | undefined, limit: number) {
    return this.db.vndProfile.findMany({
      where: { status: { not: 'INACTIVE' }, OR: [{ coverageComputedOn: null }, { coverageComputedOn: { lt: day } }], ...(after === undefined ? {} : { id: { gt: after } }) },
      orderBy: { id: 'asc' },
      take: limit,
      select: { id: true },
    });
  }
}

export { Prisma };
