import { ConflictError } from '@farmx/common/errors';
import type { Paginated } from '@farmx/common/types';
import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import { rupees } from '../../adapters/money.js';
import type { EntryRow, WalletRow } from './wallet.repository.js';

/** One signed move on one bucket. `entryKey` is unique: a replayed move is skipped. */
export interface WalletMove {
  bucket: 'CASH' | 'BONUS';
  kind: EntryRow['kind'];
  amountPaise: bigint;
  /** CASH: GST already paid inside the amount, signed like it (D-84). */
  taxPaise?: bigint;
  entryKey: string;
  bookingId?: string | null;
  paymentId?: string | null;
  invoiceId?: string | null;
  adjustmentId?: string | null;
  reason?: string | null;
  /** null = the system. */
  createdBy: string | null;
}

export interface WalletView {
  advertiserId: string;
  cash: string;
  cashPaise: number;
  bonus: string;
  bonusPaise: number;
  /** Part of the cash: GST already paid on top-ups. */
  taxPaid: string;
  /** Closed with the advertiser: every credit is refused (late money goes back to its source). */
  closed: boolean;
  closedAt: string | null;
  updatedAt: string | null;
}

export interface EntryView {
  id: string;
  kind: EntryRow['kind'];
  bucket: 'CASH' | 'BONUS';
  amount: string;
  cashAfter: string;
  bonusAfter: string;
  /** GST already paid inside the amount. */
  taxPaid: string;
  bookingId: string | null;
  paymentId: string | null;
  invoiceId: string | null;
  adjustmentId: string | null;
  reason: string | null;
  createdBy: string | null;
  createdAt: string;
}

const toView = (advertiserId: string, row: WalletRow | null): WalletView => ({
  advertiserId,
  cash: rupees(row?.cashPaise ?? 0n),
  cashPaise: Number(row?.cashPaise ?? 0n),
  bonus: rupees(row?.bonusPaise ?? 0n),
  bonusPaise: Number(row?.bonusPaise ?? 0n),
  taxPaid: rupees(row?.taxPaidPaise ?? 0n),
  closed: row?.closedAt != null,
  closedAt: row?.closedAt?.toISOString() ?? null,
  updatedAt: row?.updatedAt.toISOString() ?? null,
});

const toEntry = ({ taxPaise, ...e }: EntryRow): EntryView => ({
  ...e,
  taxPaid: rupees(taxPaise),
  amount: rupees(e.amountPaise),
  cashAfter: rupees(e.cashAfterPaise),
  bonusAfter: rupees(e.bonusAfterPaise),
  createdAt: e.createdAt.toISOString(),
});

export const walletClosed = () =>
  new ConflictError('The ad wallet is closed', { details: { reason: 'WALLET_CLOSED' } });

/**
 * The ad wallet: cash (top-ups, refunds, credits) and bonus (top-up bonus; a pre-GST discount,
 * never cash). Every change locks the wallet row, writes append-only entries with the balances
 * after them, and is idempotent per entry key. Balances never go below zero (CHECK as backstop).
 */
export class WalletService {
  constructor(private readonly deps: Pick<Cradle, 'walletRepository'>) {}

  /** Float, reconciliation and flows (reports / insights features). */
  get reportReads(): Pick<Cradle['walletRepository'], 'float' | 'flows'> {
    return this.deps.walletRepository;
  }

  /** Locks (creating if needed) and returns the wallet: the lock order is booking → wallet. */
  lock(tx: Tx, advertiserId: string): Promise<WalletRow> {
    return this.deps.walletRepository.lock(tx, advertiserId);
  }

  /**
   * Applies moves in order. A CLOSED wallet refuses any credit (409 WALLET_CLOSED); a debit
   * beyond the balance is 409 INSUFFICIENT_FUNDS with what is missing.
   */
  async post(
    tx: Tx,
    advertiserId: string,
    moves: readonly WalletMove[],
    close?: { closedAt: Date },
  ): Promise<WalletRow> {
    const repo = this.deps.walletRepository;
    const wallet = await repo.lock(tx, advertiserId);
    const done = await repo.existingKeys(
      tx,
      moves.map((m) => m.entryKey),
    );
    const todo = moves.filter((m) => !done.has(m.entryKey) && m.amountPaise !== 0n);
    if (todo.length === 0 && close === undefined) return wallet;
    let cash = wallet.cashPaise;
    let bonus = wallet.bonusPaise;
    let taxPaid = wallet.taxPaidPaise;
    const entries = todo.map((m) => {
      if (m.amountPaise > 0n && wallet.closedAt !== null) throw walletClosed();
      if (m.bucket === 'CASH') cash += m.amountPaise;
      else bonus += m.amountPaise;
      taxPaid += m.taxPaise ?? 0n;
      if (cash < 0n || bonus < 0n)
        throw new ConflictError('Not enough money in the ad wallet', {
          details: {
            reason: 'INSUFFICIENT_FUNDS',
            bucket: m.bucket,
            shortBy: rupees(m.bucket === 'CASH' ? -cash : -bonus),
          },
        });
      return {
        advertiserId,
        kind: m.kind,
        bucket: m.bucket,
        amountPaise: m.amountPaise,
        cashAfterPaise: cash,
        bonusAfterPaise: bonus,
        taxPaise: m.taxPaise ?? 0n,
        entryKey: m.entryKey,
        bookingId: m.bookingId ?? null,
        paymentId: m.paymentId ?? null,
        invoiceId: m.invoiceId ?? null,
        adjustmentId: m.adjustmentId ?? null,
        reason: m.reason ?? null,
        createdBy: m.createdBy,
      };
    });
    await repo.write(tx, advertiserId, entries, {
      cashPaise: cash,
      bonusPaise: bonus,
      taxPaidPaise: taxPaid,
      ...(close === undefined ? {} : { closedAt: close.closedAt }),
    });
    return {
      ...wallet,
      cashPaise: cash,
      bonusPaise: bonus,
      taxPaidPaise: taxPaid,
      closedAt: close?.closedAt ?? wallet.closedAt,
    };
  }

  async view(advertiserId: string): Promise<WalletView> {
    return toView(advertiserId, await this.deps.walletRepository.find(advertiserId));
  }

  async ledger(
    advertiserId: string,
    query: { cursor?: string; limit: number },
  ): Promise<Paginated<EntryView>> {
    const page = await this.deps.walletRepository.ledger(advertiserId, query);
    return { ...page, items: page.items.map(toEntry) };
  }

  async list(query: {
    cursor?: string;
    limit: number;
  }): Promise<Paginated<WalletView & { id: string }>> {
    const page = await this.deps.walletRepository.list(query);
    return {
      ...page,
      items: page.items.map((r) => ({ ...toView(r.advertiserId, r), id: r.advertiserId })),
    };
  }
}
