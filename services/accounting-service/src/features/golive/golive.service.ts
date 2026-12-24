import { CHARTERED_ACCOUNTANT_ROLE, MANAGING_DIRECTOR_ROLE } from '@farmx/common/auth';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { fromDateColumn, istDay } from '../../shared/clock.js';
import { actorOf, atVersion, conflict, samePerson } from '../../shared/helpers.js';
import type { StaffRow } from '../sync/index.js';

export interface GoLiveCheck {
  id: string;
  name: string;
  ok: boolean;
  detail: string;
}
export interface GoLiveInput {
  expectedVersion: number;
  note: string;
}

/**
 * From test books to the legal books: one-way. Everything on the list must be right first; from then on
 * nothing can be cleared, by nobody.
 */
export class GoLiveService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'booksRepository'
      | 'ledgerRepository'
      | 'vouchersRepository'
      | 'rulesRepository'
      | 'tieOutsService'
      | 'syncService'
      | 'upstreams'
      | 'runInTransaction'
      | 'auditRepository'
    >,
  ) {}

  async status() {
    const s = await this.deps.booksRepository.settings();
    const startsOn = s.booksStartDate === null ? null : fromDateColumn(s.booksStartDate);
    const live = s.ledgerMode === 'LIVE';
    const checks = live ? [] : await this.checks(startsOn, s.rebuiltAt);
    return {
      ledgerMode: s.ledgerMode,
      booksStartDate: startsOn,
      version: s.version,
      ready: !live && checks.every((c) => c.ok),
      checks,
    };
  }

  /** The switch. Asked again under the lock: what others can still change in the meantime. */
  async goLive(c: Caller, input: GoLiveInput) {
    const { checks } = await this.status();
    const open = checks.filter((x) => !x.ok);
    if (open.length > 0)
      throw conflict('NOT_READY', `Not ready: ${open.map((x) => x.name).join('; ')}`, {
        checks: open.map((x) => x.id),
      });
    await this.deps.runInTransaction(async (tx) => {
      const { booksRepository, vouchersRepository, auditRepository } = this.deps;
      const s = atVersion(
        await booksRepository.lockSettings(tx),
        input.expectedVersion,
        'Accounting settings',
      );
      if (s.ledgerMode === 'LIVE') throw conflict('LIVE_BOOKS', 'The books are live already');
      const opening = await vouchersRepository.activeOpening(tx);
      if (opening?.status === 'PENDING_APPROVAL')
        throw conflict('NOT_READY', 'Opening balances wait for approval', { checks: ['opening'] });
      if (opening !== null && (await vouchersRepository.lock(tx, opening.id))?.makerId === c.userId)
        throw samePerson('Someone other than the maker of the opening balances must go live');
      await booksRepository.updateSettings(tx, { ledgerMode: 'LIVE' });
      await auditRepository.record(tx, actorOf(c), {
        action: 'books.live',
        targetType: 'settings',
        targetId: 'books',
        before: { ledgerMode: s.ledgerMode },
        after: {
          ledgerMode: 'LIVE',
          booksStartDate: s.booksStartDate,
          opening: opening?.voucherNo,
        },
        reason: input.note,
      });
    });
    return this.status();
  }

  private async checks(startsOn: string | null, rebuiltAt: Date | null): Promise<GoLiveCheck[]> {
    const { ledgerRepository, vouchersRepository, booksRepository, rulesRepository } = this.deps;
    const started = startsOn !== null && startsOn <= istDay();
    const [opening, before, sources, counts, proof, rules, tieOuts, people] = await Promise.all([
      vouchersRepository.activeOpening(),
      started ? ledgerRepository.before(undefined, startsOn) : { entries: 0 },
      this.deps.syncService.sources(),
      this.deps.syncService.openCounts(),
      booksRepository.wholeProof(),
      rulesRepository.all(),
      this.deps.tieOutsService.all(),
      this.people(),
    ]);
    const late = sources.filter((s) => s.late).map((s) => s.name);
    const changed = rules.reduce<Date | null>(
      (last, r) => (last === null || r.createdAt > last ? r.createdAt : last),
      null,
    );
    const wrong = tieOuts.filter((t) => !t.ok).map((t) => t.name);
    const posting = counts.POSTING ?? 0;
    const check = (id: string, name: string, ok: boolean, bad: string, good = 'Done') => ({
      id,
      name,
      ok,
      detail: ok ? good : bad,
    });
    return [
      check(
        'start',
        'The books start date has come',
        started,
        startsOn === null
          ? 'Set the books start date: the first day of a month'
          : `The books start on ${startsOn}`,
        `The books start on ${String(startsOn)}`,
      ),
      check(
        'opening',
        'Opening balances are approved',
        started && (opening?.status === 'APPROVED' || (opening === null && before.entries === 0)),
        opening === null
          ? 'Take the balances before the start date over as opening balances'
          : `${opening.voucherNo} waits for a second person`,
        opening === null ? 'Not needed: nothing stands before the start date' : opening.voucherNo,
      ),
      check(
        'sources',
        'Every service was read in the last hours',
        late.length === 0,
        `Not up to date: ${late.join(', ')}`,
      ),
      check(
        'posting',
        'No record waits to be posted',
        posting === 0,
        `${String(posting)} records could not post: see Needs attention`,
      ),
      check(
        'rules',
        'The books were rebuilt after the last change of a rule',
        changed === null || (rebuiltAt !== null && rebuiltAt > changed),
        'A rule changed: rebuild the test books',
      ),
      check(
        'proof',
        'Debits equal credits, in every month',
        proof.difference === 0 && proof.wrongBalances === 0,
        'The balances do not match the entries: call the technical team',
      ),
      check(
        'tie-outs',
        'Every balance agrees with its owner',
        wrong.length === 0,
        `Differences: ${wrong.join(', ')}`,
      ),
      check('people', 'The people are there', people.length === 0, people.join('. ')),
    ];
  }

  /** Two approvers, the Managing Director and the CA: without them payments or a month close stop. */
  private async people(): Promise<string[]> {
    const active = async (query: string) =>
      (await this.deps.upstreams.get<StaffRow[]>('auth', `/internal/access/staff?${query}`)).filter(
        (p) => p.status === 'ACTIVE',
      ).length;
    const [approvers, directors, accountants] = await Promise.all([
      active('permission=accounting.approve'),
      active(`roleKey=${MANAGING_DIRECTOR_ROLE}`),
      active(`roleKey=${CHARTERED_ACCOUNTANT_ROLE}`),
    ]);
    return [
      ...(approvers >= 2 ? [] : ['At least two people must be able to approve entries']),
      ...(directors > 0 ? [] : ['Nobody has the Managing Director role']),
      ...(accountants > 0 ? [] : ['The Chartered Accountant has no login']),
    ];
  }
}
