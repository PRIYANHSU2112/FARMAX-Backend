import { ValidationError } from '@farmx/common/errors';
import { type Tx, advisoryXactLock } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { fromDateColumn, fyStart, istDay } from '../../shared/clock.js';
import { gstSplit } from '../../shared/gst.js';
import { conflict, found, pageOf } from '../../shared/helpers.js';
import type { Leg } from '../ledger/index.js';
import { ruleOn } from '../rules/index.js';

/** What the TDS was taken for: the TDS return groups by it. */
export const TDS_NATURES = [
  'CONTRACTOR',
  'PROFESSIONAL',
  'TECHNICAL',
  'RENT_PROPERTY',
  'RENT_MACHINERY',
  'COMMISSION',
  'OTHER',
] as const;

export interface ExpenseBillInput {
  partyId: string;
  billNo: string;
  billDate: string;
  dueOn?: string | null;
  /** The warehouse the bill is for: its GSTIN and its costs. */
  warehouseId?: string | null;
  lines: {
    accountId: string;
    description: string;
    warehouseId?: string | null;
    amountPaise: number;
    gstPaise?: number;
    /** GST the law does not let us claim (food, cars …): it becomes part of the cost. */
    noCredit?: boolean;
  }[];
  totalPaise: number;
  reverseCharge?: boolean;
  tdsNature?: (typeof TDS_NATURES)[number] | null;
  tdsBps?: number | null;
  receipts: string[];
  note?: string | null;
}

export interface ProviderBillInput {
  partyId: string;
  /** Services finished up to this day. */
  upTo: string;
  billNo?: string | null;
  billDate?: string | null;
  dueOn?: string | null;
  /** Their own amount before GST; left out = what we booked. */
  valuePaise?: number | null;
  gstPaise?: number;
  receipts?: string[];
  note?: string | null;
}

/** Services on one bill at most. */
const MAX_SERVICES = 500;
/** Rounding on the paper. */
const ROUND_PAISE = 100;

const yearOf = (day: string) => {
  const from = fyStart(day);
  return { from, to: `${String(Number(from.slice(0, 4)) + 1)}-03-31` };
};
const rs = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`;

/** Bills Finance enters: expenses, and the vets and labs. A second person approves each of them. */
export class BillsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'vouchersService'
      | 'vouchersRepository'
      | 'accountsRepository'
      | 'ledgerRepository'
      | 'ledgerPosting'
      | 'rulesService'
      | 'mediaFiles'
      | 'upstreams'
    >,
  ) {}

  // ── expenses ──

  async expense(c: Caller, input: ExpenseBillInput) {
    const files = this.scans(c, input.receipts);
    const gstin = await this.deps.upstreams.gstinOf(input.warehouseId);
    const rules = await this.deps.rulesService.load();
    const ownCharge = input.reverseCharge === true;
    if (ownCharge && ruleOn(rules, 'gst.reverse_charge', input.billDate) !== true)
      throw conflict(
        'REVERSE_CHARGE_OFF',
        'Reverse charge is switched off in the accounting rules: ask the CA first',
      );
    return this.deps.vouchersService.save(c, async (tx) => {
      const party = await this.party(tx, input.partyId);
      const issues: { path: string; message: string }[] = [];
      const issue = (path: string, message: string) => void issues.push({ path, message });
      this.dates(input, issue);
      const sum = (pick: (l: ExpenseBillInput['lines'][number]) => number) =>
        input.lines.reduce((n, l) => n + pick(l), 0);
      const value = sum((l) => l.amountPaise);
      const gst = sum((l) => l.gstPaise ?? 0);
      const claimed = sum((l) => (l.noCredit === true ? 0 : (l.gstPaise ?? 0)));
      if (gst > 0 && !ownCharge && party.gstin === null)
        issue('partyId', `${party.name} has no GSTIN, so its bill cannot charge GST`);
      if (gst > 0 && gstin === null) issue('warehouseId', 'Our GSTIN is not set for this place');
      const owed = value + (ownCharge ? 0 : gst);
      const round = input.totalPaise - owed;
      if (Math.abs(round) > ROUND_PAISE)
        issue(
          'totalPaise',
          `The lines add up to ${rs(owed)}, the bill says ${rs(input.totalPaise)}`,
        );
      await this.expenseAccounts(
        tx,
        input.lines.map((l) => l.accountId),
        issue,
      );
      if (issues.length > 0) throw new ValidationError(issues);
      await this.onlyOnce(tx, party, input.billNo, input.billDate);

      const tds = Math.round((value * (input.tdsBps ?? 0)) / 10_000);
      const split = gstSplit(gst, party.gstin, gstin);
      const partyId = party.id;
      const legs: Leg[] = input.lines.map((l) => ({
        account: l.accountId,
        dr: l.amountPaise + (l.noCredit === true ? (l.gstPaise ?? 0) : 0),
        warehouseId: l.warehouseId ?? input.warehouseId ?? null,
        note: l.description,
      }));
      if (ownCharge) {
        // We owe this GST ourselves and may claim it at once: no supplier files it, so no 2B match.
        const own = gstSplit(claimed, party.gstin, gstin);
        legs.push(
          { account: 'INPUT_CGST', dr: own.cgstPaise, gstin },
          { account: 'INPUT_SGST', dr: own.sgstPaise, gstin },
          { account: 'INPUT_IGST', dr: own.igstPaise, gstin },
          { account: 'RCM_PAYABLE', cr: gst, gstin, partyId },
        );
      } else legs.push({ account: 'INPUT_GST_PENDING', dr: claimed, gstin, partyId });
      legs.push(
        { account: 'ROUND_OFF', dr: round },
        { account: 'TDS_PAYABLE', cr: tds, partyId, note: input.tdsNature ?? null },
        { account: 'EXPENSE_PAYABLE', cr: input.totalPaise - tds, partyId },
      );
      return {
        kind: 'EXPENSE_BILL',
        entryDate: await this.deps.vouchersService.openDay(tx, input.billDate),
        narration: input.note ?? `Bill ${input.billNo} of ${party.name}`,
        lines: await this.deps.ledgerPosting.lines(tx, legs),
        partyId,
        reference: input.billNo,
        files,
        doc: {
          type: 'EXPENSE_BILL',
          docDate: input.billDate,
          dueOn: input.dueOn ?? null,
          partyId,
          partyName: party.name,
          partyGstin: party.gstin,
          gstin,
          placeOfSupply: gstin?.slice(0, 2) ?? null,
          warehouseId: input.warehouseId ?? null,
          taxablePaise: value,
          ...split,
          roundOffPaise: round,
          totalPaise: input.totalPaise,
          duePaise: input.totalPaise - tds,
          lines: input.lines.map((l) => ({
            description: l.description,
            taxablePaise: l.amountPaise,
            ...gstSplit(l.gstPaise ?? 0, party.gstin, gstin),
            totalPaise: l.amountPaise + (l.gstPaise ?? 0),
          })),
          reference: input.billNo,
          meta: {
            tdsPaise: tds,
            tdsNature: input.tdsNature ?? null,
            tdsBps: input.tdsBps ?? 0,
            reverseCharge: ownCharge,
            noCreditPaise: gst - claimed,
            files: files.length,
          },
        },
      };
    });
  }

  // ── vets and labs ──

  async providers(q: { q?: string; cursor?: string; limit: number }) {
    return pageOf(await this.deps.accountsRepository.providers(q), q.limit);
  }

  /** Finished services of one provider that no bill names yet. */
  async services(partyId: string, q: { upTo?: string; cursor?: string; limit: number }) {
    await this.party(undefined, partyId);
    const { upTo, cursor: after, limit } = q;
    const rows = await this.deps.vouchersRepository.unbilled(undefined, partyId, {
      upTo,
      after,
      limit: limit + 1,
    });
    return pageOf(
      rows.map((r) => ({ ...r, day: fromDateColumn(r.day) })),
      limit,
    );
  }

  /**
   * One bill for the services of a vet or a lab. Their fees are booked the day each service was given;
   * the bill adds the GST they charge, a difference to our own amount, and the TDS.
   */
  async provider(c: Caller, input: ProviderBillInput) {
    const files = this.scans(c, input.receipts ?? []);
    const gstin = await this.deps.upstreams.gstinOf(null);
    const rules = await this.deps.rulesService.load();
    return this.deps.vouchersService.save(c, async (tx) => {
      const party = await this.party(tx, input.partyId, 'PROVIDER');
      const partyId = party.id;
      const gst = input.gstPaise ?? 0;
      const day = input.billDate ?? input.upTo;
      const issues: { path: string; message: string }[] = [];
      const issue = (path: string, message: string) => void issues.push({ path, message });
      this.dates({ billDate: day, dueOn: input.dueOn }, issue);
      if (input.upTo > istDay()) issue('upTo', 'The day cannot be in the future');
      if (gst > 0 && party.gstin === null)
        issue('gstPaise', `${party.name} has no GSTIN, so its bill cannot charge GST`);
      if (gst > 0 && gstin === null) issue('gstPaise', 'The GSTIN of the company is not set');
      if (issues.length > 0) throw new ValidationError(issues);
      // One bill of a provider at a time: no service lands on two bills.
      await this.onlyOnce(tx, party, input.billNo ?? null, day);
      const services = await this.deps.vouchersRepository.unbilled(tx, partyId, {
        upTo: input.upTo,
        limit: MAX_SERVICES,
      });
      if (services.length === 0)
        throw conflict(
          'NOTHING_TO_BILL',
          'No finished service is waiting for a bill up to this day',
        );
      const booked = services.reduce((n, s) => n + Number(s.amountPaise), 0);
      const value = input.valuePaise ?? booked;

      const year = yearOf(day);
      const before = await this.deps.vouchersRepository.providerBills(
        tx,
        partyId,
        year.from,
        year.to,
      );
      const bps = Number(ruleOn(rules, 'tds.professional_bps', day));
      const limit = Number(ruleOn(rules, 'tds.professional_limit_paise', day));
      const fees = before.valuePaise + value;
      // Above the limit it counts for the whole year; what this bill cannot carry, the next one does.
      const missing = fees > limit ? Math.round((fees * bps) / 10_000) - before.tdsPaise : 0;
      const tds = Math.min(Math.max(missing, 0), value);
      const total = value + gst;
      const legs: Leg[] = [
        { account: 'SERVICE_COST', dr: value - booked, note: 'Difference to the amount booked' },
        { account: 'INPUT_GST_PENDING', dr: gst, gstin, partyId },
        { account: 'PROVIDER_PAYABLE', cr: total - booked, partyId },
        { account: 'PROVIDER_PAYABLE', dr: tds, partyId },
        { account: 'TDS_PAYABLE', cr: tds, partyId, note: 'PROFESSIONAL' },
      ];
      return {
        kind: 'PROVIDER_BILL',
        entryDate: await this.deps.vouchersService.openDay(tx, day),
        narration:
          input.note ??
          `${String(services.length)} services of ${party.name} up to ${input.upTo}${input.billNo == null ? '' : `, bill ${input.billNo}`}`,
        lines: await this.deps.ledgerPosting.lines(tx, legs),
        totalPaise: total,
        partyId,
        reference: input.billNo ?? null,
        files,
        doc: {
          type: 'PROVIDER_BILL',
          docDate: day,
          dueOn: input.dueOn ?? null,
          partyId,
          partyName: party.name,
          partyGstin: party.gstin,
          gstin,
          placeOfSupply: gstin?.slice(0, 2) ?? null,
          taxablePaise: value,
          ...gstSplit(gst, party.gstin, gstin),
          totalPaise: total,
          duePaise: total - tds,
          lines: services.map((s) => ({
            description: `${fromDateColumn(s.day)} · ${s.text}`,
            taxablePaise: Number(s.amountPaise),
            totalPaise: Number(s.amountPaise),
          })),
          reference: input.billNo ?? null,
          meta: {
            services: services.map((s) => s.serviceId),
            bookedPaise: booked,
            tdsPaise: tds,
            tdsNature: 'PROFESSIONAL',
            tdsBps: tds === 0 ? 0 : bps,
            files: files.length,
          },
        },
      };
    });
  }

  // ── shared ──

  private scans(c: Caller, receipts: readonly string[]) {
    return receipts.map((r, i) =>
      this.deps.mediaFiles.verify(r, c.userId, `receipts.${String(i)}`, 'vendor_document'),
    );
  }

  private async party(tx: Tx | undefined, partyId: string, type?: string) {
    const [party] = await this.deps.ledgerRepository.parties(tx, [partyId]);
    const p = found(party ?? null, 'Party');
    if (type !== undefined && p.type !== type)
      throw new ValidationError([{ path: 'partyId', message: `${p.name} is not a vet or a lab` }]);
    return p;
  }

  private dates(
    d: { billDate: string; dueOn?: string | null },
    issue: (path: string, message: string) => void,
  ) {
    if (d.billDate > istDay()) issue('billDate', 'The date of the bill cannot be in the future');
    if (d.dueOn != null && d.dueOn < d.billDate)
      issue('dueOn', 'The due date cannot be before the bill');
  }

  private async expenseAccounts(
    tx: Tx,
    ids: string[],
    issue: (path: string, message: string) => void,
  ) {
    const known = new Map(
      (await this.deps.ledgerRepository.accounts(tx, [...new Set(ids)])).map((a) => [a.id, a]),
    );
    ids.forEach((id, i) => {
      const a = known.get(id);
      // Things that last (a cold room, a deposit) go on an asset account Finance made for them.
      if (a?.type !== 'EXPENSE' && !(a?.type === 'ASSET' && a.systemKey === null))
        issue(`lines.${String(i)}.accountId`, 'Choose an expense account');
    });
  }

  /** The same bill number of the same party counts once a year. Waits for a bill being made now. */
  private async onlyOnce(
    tx: Tx,
    party: { id: string; name: string },
    billNo: string | null,
    day: string,
  ) {
    await advisoryXactLock(tx, `accounting:bill:${party.id}`);
    if (billNo === null) return;
    const same = await this.deps.vouchersRepository.sameNumber(tx, {
      kinds: ['EXPENSE_BILL', 'PROVIDER_BILL'],
      partyId: party.id,
      reference: billNo,
      ...yearOf(day),
    });
    if (same !== null)
      throw conflict('SAME_BILL', `Bill ${billNo} of ${party.name} is entered already: ${same}`);
  }
}
