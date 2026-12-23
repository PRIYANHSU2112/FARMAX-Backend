import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';
import type { Cradle } from '@fastify/awilix';

/** Only place that touches `acc_rules`. */
export class RulesRepository {
  constructor(private readonly deps: Pick<Cradle, 'db'>) {}

  all(tx?: Tx) {
    return (tx ?? this.deps.db).accRule.findMany({
      orderBy: [{ key: 'asc' }, { validFrom: 'desc' }],
    });
  }

  insert(tx: Tx, data: Prisma.AccRuleCreateInput) {
    return tx.accRule.create({ data });
  }
}
