import { ValidationError } from '@farmx/common/errors';
import { type Tx, isUniqueViolation } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { fromDateColumn, istDay, toDateColumn } from '../../shared/clock.js';
import { actorOf, conflict } from '../../shared/helpers.js';
import { RULES, type RuleDef, type RuleKey, type RuleValue } from './rules.catalog.js';

export interface RuleInput {
  key: RuleKey;
  value: RuleValue;
  validFrom: string;
  reason: string;
}

/** Every dated value, newest first per rule. */
export type RuleSet = ReadonlyMap<string, readonly { from: string; value: RuleValue }[]>;

/** The value in force on a day. */
export const ruleOn = (set: RuleSet, key: RuleKey, day: string): RuleValue => {
  const def = RULES.find((r) => r.key === key) as RuleDef;
  return set.get(key)?.find((v) => v.from <= day)?.value ?? def.value;
};

/** The CA's choices, dated (acc_rules). Rows are only added, so the past stays readable. */
export class RulesService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'rulesRepository' | 'ledgerRepository' | 'runInTransaction' | 'auditRepository'
    >,
  ) {}

  async load(tx?: Tx): Promise<RuleSet> {
    const set = new Map<string, { from: string; value: RuleValue }[]>();
    for (const r of await this.deps.rulesRepository.all(tx)) {
      const list = set.get(r.key) ?? [];
      list.push({ from: fromDateColumn(r.validFrom), value: r.value as RuleValue });
      set.set(r.key, list);
    }
    return set;
  }

  async list() {
    const today = istDay();
    const [set, rows] = await Promise.all([this.load(), this.deps.rulesRepository.all()]);
    return RULES.map((r: RuleDef) => ({
      key: r.key,
      group: r.group,
      label: r.label,
      help: r.help,
      kind: typeof r.value,
      max: r.max ?? null,
      standard: r.value,
      value: ruleOn(set, r.key as RuleKey, today),
      history: rows
        .filter((x) => x.key === r.key)
        .map((x) => ({
          validFrom: fromDateColumn(x.validFrom),
          value: x.value as RuleValue,
          reason: x.reason,
          createdBy: x.createdBy,
          createdAt: x.createdAt,
        })),
    }));
  }

  async change(c: Caller, input: RuleInput) {
    const def: RuleDef | undefined = RULES.find((r) => r.key === input.key);
    if (def === undefined || typeof input.value !== typeof def.value)
      throw new ValidationError([
        {
          path: 'value',
          message: def === undefined ? 'Unknown rule' : `Must be a ${typeof def.value}`,
        },
      ]);
    if (typeof input.value === 'number' && input.value > (def.max ?? 0))
      throw new ValidationError([{ path: 'value', message: `At most ${String(def.max ?? 0)}` }]);
    try {
      await this.deps.runInTransaction(async (tx) => {
        const locked = await this.deps.ledgerRepository.lockedThrough(tx);
        if (locked !== null && input.validFrom.slice(0, 7) <= locked)
          throw conflict(
            'MONTH_LOCKED',
            `${input.validFrom.slice(0, 7)} is locked; choose a later first day`,
          );
        const before = ruleOn(await this.load(tx), input.key, input.validFrom);
        await this.deps.rulesRepository.insert(tx, {
          key: input.key,
          value: input.value,
          validFrom: toDateColumn(input.validFrom),
          reason: input.reason,
          createdBy: c.userId,
        });
        await this.deps.auditRepository.record(tx, actorOf(c), {
          action: 'rule.change',
          targetType: 'rule',
          targetId: input.key,
          before: { value: before },
          after: { value: input.value, validFrom: input.validFrom },
          reason: input.reason,
        });
      });
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict(
          'RULE_DATE_TAKEN',
          'This rule already has a value from that day; choose another day',
        );
      throw err;
    }
    return (await this.list()).find((r) => r.key === input.key);
  }
}
