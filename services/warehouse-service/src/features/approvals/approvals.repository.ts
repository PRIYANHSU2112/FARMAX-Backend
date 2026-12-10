import { type Tx, withPrismaErrors } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

import { uuidv7 } from '../../adapters/uuid.js';
import type { Tier } from './approvals.rules.js';

const RULE = {
  subject: true,
  tier: true,
  minUnits: true,
  minPct: true,
  minValue: true,
  permission: true,
  label: true,
  version: true,
  updatedByUserId: true,
  updatedAt: true,
} as const satisfies Prisma.WmsApprovalRuleSelect;
export type RuleRow = Prisma.WmsApprovalRuleGetPayload<{ select: typeof RULE }>;

/** Only place that touches `warehouse_approval_rules`. */
export class ApprovalsRepository {
  private readonly db: Cradle['db'];

  constructor({ db }: Pick<Cradle, 'db'>) {
    this.db = db;
  }

  rules(subjects: readonly string[], tx?: Tx): Promise<RuleRow[]> {
    return withPrismaErrors(() =>
      (tx ?? this.db).wmsApprovalRule.findMany({
        where: { subject: { in: [...subjects] } },
        select: RULE,
        orderBy: [{ subject: 'asc' }, { tier: 'asc' }],
      }),
    );
  }

  /** Serializes saves of one subject (transaction-scoped advisory lock on the subject). */
  async lockSubject(tx: Tx, subject: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'wms_approval:' + subject}))`;
  }

  async replace(tx: Tx, subject: string, tiers: readonly Tier[], version: number, userId: string) {
    await tx.wmsApprovalRule.deleteMany({ where: { subject } });
    await tx.wmsApprovalRule.createMany({
      data: tiers.map((t) => ({
        id: uuidv7(),
        subject,
        tier: t.tier,
        minUnits: t.minUnits,
        minPct: t.minPct,
        minValue: t.minValue,
        permission: t.permission,
        label: t.label,
        version,
        updatedByUserId: userId,
      })),
    });
  }
}
