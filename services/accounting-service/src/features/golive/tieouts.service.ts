import type { Cradle } from '@fastify/awilix';

import { fromDateColumn, istDay, monthOf, toDateColumn } from '../../shared/clock.js';
import type { AdWalletRow } from '../adwallets/index.js';
import { OPEN_ACCOUNT } from '../documents/index.js';
import { ruleOn } from '../rules/index.js';
import type { GatewaySummary } from '../sync/index.js';

/** One balance of the books next to the same figure at the service that owns it. */
export interface TieOut {
  id: string;
  name: string;
  /** Who keeps the other figure. */
  owner: string;
  booksPaise: number;
  ownerPaise: number | null;
  differencePaise: number | null;
  ok: boolean;
  /** The owner could not be asked. */
  error: string | null;
  /** The parties that differ most. */
  items: { name: string; booksPaise: number; ownerPaise: number; differencePaise: number }[];
}

interface Spec {
  id: string;
  name: string;
  owner: string;
  account: string;
  /** What we owe on it is plus; an asset is plus as a debit. */
  asset?: boolean;
  /** One figure, or one per party (by the owner's id, or by our party). */
  ask: () => Promise<number | Map<string, number>>;
  by?: 'refId' | 'partyId';
}

const FAR = '2099-12-31';
const SHOWN = 20;
const PAGE = 200;

/**
 * Daily proof that the books and the services agree: what we owe each vendor, driver, supplier and
 * customer wallet is counted twice, by two programs. A difference is a missing or a wrong entry.
 */
export class TieOutsService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'ledgerRepository'
      | 'documentsRepository'
      | 'vouchersRepository'
      | 'paymentsRepository'
      | 'rulesService'
      | 'upstreams'
      | 'logger'
    >,
  ) {}

  async all(): Promise<TieOut[]> {
    const { upstreams } = this.deps;
    // Two checks share one answer; each reports a failure itself.
    const vendors = upstreams.get<{ vendorId: string; notDuePaise: number; duePaise: number }[]>(
      'vendor',
      '/internal/settlements/accounting/balances',
    );
    const register = this.register();
    for (const shared of [vendors, register]) shared.catch(() => undefined);
    const vendor = (what: 'notDuePaise' | 'duePaise') => async () =>
      new Map((await vendors).map((v) => [v.vendorId, v[what]]));
    const open = (account: string) => async () => (await register).get(account) ?? new Map();

    const specs: Spec[] = [
      {
        id: 'vendors-not-due',
        name: 'Vendors, goods not delivered yet',
        owner: 'Vendor settlements',
        account: 'VENDOR_NOT_DUE',
        ask: vendor('notDuePaise'),
      },
      {
        id: 'vendors-due',
        name: 'Vendors, to be paid',
        owner: 'Vendor settlements',
        account: 'VENDOR_DUE',
        ask: vendor('duePaise'),
      },
      {
        id: 'suppliers',
        name: 'Suppliers of our own stock',
        owner: 'Open bills',
        account: 'SUPPLIER_PAYABLE',
        by: 'partyId',
        ask: open('SUPPLIER_PAYABLE'),
      },
      {
        id: 'expenses',
        name: 'Expense bills',
        owner: 'Open bills',
        account: 'EXPENSE_PAYABLE',
        by: 'partyId',
        ask: open('EXPENSE_PAYABLE'),
      },
      {
        id: 'providers',
        name: 'Vets and labs',
        owner: 'Open bills, and services without a bill',
        account: 'PROVIDER_PAYABLE',
        by: 'partyId',
        ask: open('PROVIDER_PAYABLE'),
      },
      {
        id: 'drivers',
        name: 'Drivers',
        owner: 'Driver statements',
        account: 'DRIVER_PAYABLE',
        ask: async () =>
          new Map(
            (
              await upstreams.get<{ driverId: string; duePaise: number }[]>(
                'logistics',
                '/internal/logistics/accounting/balances',
              )
            ).map((d) => [d.driverId, d.duePaise]),
          ),
      },
      {
        id: 'ad-wallets',
        name: 'Ad wallets of vendors',
        owner: 'Ads',
        account: 'AD_WALLET',
        ask: () => this.adWallets(),
      },
      {
        id: 'customer-wallets',
        name: 'Wallets of customers',
        owner: 'Wallet',
        account: 'CUSTOMER_WALLETS',
        ask: async () =>
          (
            await upstreams.get<{ walletsPaise: number }>(
              'wallet',
              '/internal/wallet/accounting/totals',
            )
          ).walletsPaise,
      },
      ...(await this.points()),
      {
        id: 'razorpay',
        name: 'Razorpay, money on its way to our bank',
        owner: 'Payments',
        account: 'GATEWAY_CLEARING',
        asset: true,
        ask: async () => {
          const s = await upstreams.get<GatewaySummary>(
            'payment',
            '/internal/payments/settlements/summary',
          );
          return s.payments.amountPaise - s.refunds.amountPaise + s.onTheWay.bookedPaise;
        },
      },
      {
        id: 'other-sales',
        name: 'Invoices for other sales',
        owner: 'Open invoices',
        account: 'OTHER_RECEIVABLES',
        by: 'partyId',
        ask: open('OTHER_RECEIVABLES'),
      },
      {
        id: 'branches',
        name: 'Stock between our own GSTINs',
        owner: 'Always zero',
        account: 'BRANCH_TRANSFER',
        ask: () => Promise.resolve(0),
      },
    ];
    return Promise.all(specs.map((s) => this.compare(s)));
  }

  private async compare(s: Spec): Promise<TieOut> {
    const { ledgerRepository, logger } = this.deps;
    const debit = await ledgerRepository.balanceOf(s.account, FAR);
    const booksPaise = s.asset === true ? debit : -debit;
    const { id, name, owner } = s;
    let theirs: number | Map<string, number>;
    try {
      theirs = await s.ask();
    } catch (err) {
      logger.warn({ err, tieOut: id }, 'tie-out not possible');
      return {
        id,
        name,
        owner,
        booksPaise,
        ownerPaise: null,
        differencePaise: null,
        ok: false,
        error: 'The other service does not answer; try again in a few minutes',
        items: [],
      };
    }
    const items = typeof theirs === 'number' ? [] : await this.parties(s, booksPaise, theirs);
    const ownerPaise =
      typeof theirs === 'number' ? theirs : [...theirs.values()].reduce((n, p) => n + p, 0);
    return {
      id,
      name,
      owner,
      booksPaise,
      ownerPaise,
      differencePaise: booksPaise - ownerPaise,
      ok: booksPaise === ownerPaise && items.length === 0,
      error: null,
      items: items.slice(0, SHOWN),
    };
  }

  /** Party by party: two mistakes that cancel out in the total still show. */
  private async parties(
    { account, by = 'refId' }: Spec,
    booksPaise: number,
    theirs: ReadonlyMap<string, number>,
  ): Promise<TieOut['items']> {
    const { ledgerRepository } = this.deps;
    const rows = await ledgerRepository.owing(account);
    const rest = booksPaise - rows.reduce((n, r) => n + r.paise, 0);
    const books = new Map(rows.map((r) => [r[by] ?? r.partyId, r]));
    const differ = [...new Set([...books.keys(), ...theirs.keys()])]
      .map((key) => ({
        key,
        booksPaise: books.get(key)?.paise ?? 0,
        ownerPaise: theirs.get(key) ?? 0,
      }))
      .filter((x) => x.booksPaise !== x.ownerPaise)
      .sort(
        (a, b) => Math.abs(b.booksPaise - b.ownerPaise) - Math.abs(a.booksPaise - a.ownerPaise),
      );
    const names = await ledgerRepository.namesOf(
      by,
      differ.slice(0, SHOWN).map((x) => x.key),
    );
    return [...(rest === 0 ? [] : [{ key: '', booksPaise: rest, ownerPaise: 0 }]), ...differ].map(
      ({ key, ...x }) => ({
        name: key === '' ? 'Entries without a name' : (names.get(key) ?? `Unknown (${key})`),
        ...x,
        differencePaise: x.booksPaise - x.ownerPaise,
      }),
    );
  }

  /** What our own registers say is open, per account of the books and party. */
  private async register(): Promise<Map<string, Map<string, number>>> {
    const { documentsRepository, vouchersRepository, paymentsRepository } = this.deps;
    const [open, onTheWay, fees] = await Promise.all([
      documentsRepository.openTotals(),
      // The register counts a payment from the moment it is made; the books when the money is gone.
      paymentsRepository.onTheWay(),
      vouchersRepository.unbilledTotals(),
    ]);
    const totals = new Map<string, Map<string, number>>();
    const add = (account: string | undefined, partyId: string | null, paise: number) => {
      if (account === undefined) return;
      const parties = totals.get(account) ?? new Map<string, number>();
      parties.set(partyId ?? '', (parties.get(partyId ?? '') ?? 0) + paise);
      totals.set(account, parties);
    };
    for (const d of [...open, ...onTheWay]) add(OPEN_ACCOUNT[d.type], d.partyId, d.paise);
    for (const [partyId, paise] of fees) add('PROVIDER_PAYABLE', partyId, paise);
    return totals;
  }

  private async adWallets(): Promise<Map<string, number>> {
    const wallets = new Map<string, number>();
    let after: string | null = null;
    for (;;) {
      const page: { items: AdWalletRow[]; nextCursor: string | null } =
        await this.deps.upstreams.feed<AdWalletRow>(
          'ads',
          '/internal/ads/accounting/wallets',
          after,
          PAGE,
        );
      for (const w of page.items)
        wallets.set(
          w.vendorId ?? w.advertiserId,
          w.cashPaise - w.taxPaidPaise + w.refundsPaise + w.payoutsPaise,
        );
      if (page.items.length < PAGE || page.nextCursor === null) return wallets;
      after = page.nextCursor;
    }
  }

  /** Points stand in the books only when the CA wants it, as they were at the last month end. */
  private async points(): Promise<Spec[]> {
    const first = toDateColumn(`${monthOf(istDay())}-01`);
    const last = fromDateColumn(new Date(first.getTime() - 86_400_000));
    if (ruleOn(await this.deps.rulesService.load(), 'points.liability', last) !== true) return [];
    return [
      {
        id: 'points',
        name: 'Reward points at the last month end',
        owner: 'Wallet',
        account: 'POINTS_LIABILITY',
        ask: async () =>
          (
            await this.deps.upstreams.get<{ pointsPaise: number }>(
              'wallet',
              `/internal/wallet/accounting/totals?at=${last}T18:30:00.000Z`,
            )
          ).pointsPaise,
      },
    ];
  }
}
