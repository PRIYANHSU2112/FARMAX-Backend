import { ValidationError } from '@farmx/common/errors';
import { isUniqueViolation, uniqueViolationFields } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { fyStart, istDay, monthOf } from '../../shared/clock.js';
import { actorOf, atVersion, conflict, found, pageOf, plain } from '../../shared/helpers.js';
import type { AccountQuery, PartyQuery } from './accounts.repository.js';

/** Headings of the statements, per account type. The first digit of the code gives the type. */
export const ACCOUNT_GROUPS = {
  ASSET: [
    'Fixed assets',
    'Cash and bank',
    'Receivables',
    'Inventory',
    'Input GST',
    'Other current assets',
  ],
  LIABILITY: [
    'Loans',
    'Customer money',
    'Payables',
    'Ad advances',
    'Taxes payable',
    'Other current liabilities',
  ],
  EQUITY: ['Equity'],
  INCOME: ['Revenue', 'Other income'],
  EXPENSE: ['Cost of sales', 'Operating expenses'],
} as const;
type AccountType = keyof typeof ACCOUNT_GROUPS;
const TYPE_OF_DIGIT: Record<string, AccountType> = {
  1: 'ASSET',
  2: 'LIABILITY',
  3: 'EQUITY',
  4: 'INCOME',
  5: 'EXPENSE',
  6: 'EXPENSE',
};

export interface AccountInput {
  code: string;
  name: string;
  groupName: string;
  partyType?: string | null;
  gstinRequired?: boolean;
  description?: string | null;
}
export interface AccountPatch {
  expectedVersion: number;
  name?: string;
  groupName?: string;
  description?: string | null;
  active?: boolean;
}
export interface PartyInput {
  type: string;
  name: string;
  refId?: string | null;
  gstin?: string | null;
  relatedParty?: boolean;
}
export interface PartyPatch {
  expectedVersion: number;
  name?: string;
  refId?: string;
  gstin?: string | null;
  relatedParty?: boolean;
  active?: boolean;
}

const assertGroup = (type: AccountType, groupName: string): void => {
  const groups: readonly string[] = ACCOUNT_GROUPS[type];
  if (!groups.includes(groupName))
    throw new ValidationError([
      { path: 'groupName', message: `A code of this kind is ${type}: choose ${groups.join(', ')}` },
    ]);
};

const taken = (err: unknown): unknown => {
  if (!isUniqueViolation(err)) return err;
  const field = uniqueViolationFields(err)[0] === 'code' ? 'code' : 'name';
  return conflict('ACCOUNT_EXISTS', `Another account already has this ${field}`);
};

/** Chart of accounts and the parties entries are about. Accounts the system posts to keep their name and stay in use. */
export class AccountsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      'accountsRepository' | 'runInTransaction' | 'auditRepository'
    >,
  ) {}

  private get repo() {
    return this.deps.accountsRepository;
  }

  async list(q: AccountQuery) {
    const [rows, balances] = await Promise.all([
      this.repo.accounts(q),
      this.repo.balances(monthOf(fyStart(istDay()))),
    ]);
    return rows.map((a) => ({
      ...a,
      system: a.systemKey !== null,
      balancePaise: balances.get(a.id) ?? 0,
    }));
  }

  async get(id: string) {
    const a = found(await this.repo.account(id), 'Account');
    const [balances, months, history] = await Promise.all([
      this.repo.balances(monthOf(fyStart(istDay())), id),
      this.repo.accountMonths(id),
      this.deps.auditRepository.history(id),
    ]);
    return {
      ...a,
      system: a.systemKey !== null,
      balancePaise: balances.get(id) ?? 0,
      months: months.map((m) => ({
        period: m.period,
        debitPaise: Number(m._sum.debitPaise ?? 0n),
        creditPaise: Number(m._sum.creditPaise ?? 0n),
      })),
      history,
    };
  }

  async create(c: Caller, input: AccountInput) {
    const type = TYPE_OF_DIGIT[input.code.charAt(0)];
    if (type === undefined)
      throw new ValidationError([
        {
          path: 'code',
          message: 'Start with 1 (asset), 2 (liability), 3 (equity), 4 (income) or 5–6 (expense)',
        },
      ]);
    assertGroup(type, input.groupName);
    try {
      const id = await this.deps.runInTransaction(async (tx) => {
        const row = await this.repo.createAccount(tx, { ...input, type });
        await this.deps.auditRepository.record(tx, actorOf(c), {
          action: 'account.create',
          targetType: 'account',
          targetId: row.id,
          after: row,
        });
        return row.id;
      });
      return await this.get(id);
    } catch (err) {
      throw taken(err);
    }
  }

  async patch(c: Caller, id: string, { expectedVersion, ...input }: AccountPatch) {
    try {
      await this.deps.runInTransaction(async (tx) => {
        const a = atVersion(await this.repo.lockAccount(tx, id), expectedVersion, 'Account');
        if (
          a.systemKey !== null &&
          (input.name !== undefined || input.groupName !== undefined || input.active !== undefined)
        )
          throw conflict(
            'SYSTEM_ACCOUNT',
            'The system posts to this account: only its description can change',
          );
        if (input.groupName !== undefined) assertGroup(a.type, input.groupName);
        if (
          input.active === false &&
          ((await this.repo.balances('0000-00', id, tx)).get(id) ?? 0) !== 0
        )
          throw conflict(
            'ACCOUNT_HAS_BALANCE',
            'Move the balance out before you stop using this account',
          );
        const row = await this.repo.updateAccount(tx, id, input);
        await this.deps.auditRepository.record(tx, actorOf(c), {
          action: 'account.update',
          targetType: 'account',
          targetId: id,
          before: a,
          after: row,
        });
      });
    } catch (err) {
      throw taken(err);
    }
    return this.get(id);
  }

  // ── parties ──

  async listParties(q: PartyQuery) {
    const page = pageOf(await this.repo.parties(q), q.limit);
    const totals = await this.repo.partyTotals(page.items.map((p) => p.id));
    return {
      ...page,
      items: page.items.map((p) => ({ ...p, balancePaise: totals.get(p.id) ?? 0 })),
    };
  }

  async getParty(id: string) {
    const party = found(await this.repo.party(id), 'Party');
    const [balances, history] = await Promise.all([
      this.repo.partyBalances(id),
      this.deps.auditRepository.history(id),
    ]);
    return {
      ...party,
      balances: balances.map((b) => {
        const [debitPaise, creditPaise] = [Number(b.debitPaise), Number(b.creditPaise)];
        return { ...b, debitPaise, creditPaise, balancePaise: debitPaise - creditPaise };
      }),
      history,
    };
  }

  async createParty(c: Caller, input: PartyInput) {
    const id = await this.partyWrite(() =>
      this.deps.runInTransaction(async (tx) => {
        const row = await this.repo.createParty(tx, input);
        await this.deps.auditRepository.record(tx, actorOf(c), {
          action: 'party.create',
          targetType: 'party',
          targetId: row.id,
          after: plain(row),
        });
        return row.id;
      }),
    );
    return this.getParty(id);
  }

  async patchParty(c: Caller, id: string, { expectedVersion, ...input }: PartyPatch) {
    await this.partyWrite(() =>
      this.deps.runInTransaction(async (tx) => {
        const p = atVersion(await this.repo.lockParty(tx, id), expectedVersion, 'Party');
        if (input.refId !== undefined && p.refId !== null && p.refId !== input.refId)
          throw conflict('PARTY_LINKED', 'This party is already linked to another record');
        const row = await this.repo.updateParty(tx, id, input);
        await this.deps.auditRepository.record(tx, actorOf(c), {
          action: 'party.update',
          targetType: 'party',
          targetId: id,
          before: p,
          after: row,
        });
      }),
    );
    return this.getParty(id);
  }

  private async partyWrite<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      if (isUniqueViolation(err))
        throw conflict('PARTY_EXISTS', 'This record already has an accounting party');
      throw err;
    }
  }
}
