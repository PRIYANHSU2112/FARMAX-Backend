import { AppError, type ErrorCode, ServiceUnavailableError } from '@farmx/common/errors';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { LogisticsConfig } from '../config/index.js';

export type BankInput =
  | { type: 'BANK_ACCOUNT'; name: string; ifsc: string; accountNumber: string }
  | { type: 'VPA'; name: string; vpa: string };

export interface FundAccount {
  fundAccountId: string;
  status: 'VALIDATING' | 'VERIFIED' | 'FAILED';
  last4: string | null;
  vpaMasked: string | null;
  ifsc: string | null;
  nameMatch: boolean | null;
  failureReason: string | null;
}

export interface Payout {
  payoutId: string;
  sourceRef: string;
  status: 'CREATED' | 'QUEUED' | 'PROCESSING' | 'PROCESSED' | 'FAILED' | 'REVERSED';
  statusReason: string | null;
  utr: string | null;
  amountPaise: number;
}

/**
 * payment-service `/internal/payouts/*` (service token). The bank account number passes through
 * once and is never stored or logged here. Its 4xx answers are relayed; network errors / 5xx → 503.
 */
export class PaymentClient {
  constructor(private readonly deps: { config: LogisticsConfig }) {}

  createFundAccount(driverId: string, account: BankInput): Promise<FundAccount> {
    return this.call('POST', '/internal/payouts/fund-accounts', {
      ownerType: 'DRIVER',
      ownerId: driverId,
      account,
    });
  }

  ifsc(code: string): Promise<{ bank: string; branch: string; city: string | null } | null> {
    return this.call('GET', `/internal/payouts/ifsc/${encodeURIComponent(code)}`);
  }

  createPayout(input: {
    sourceRef: string;
    fundAccountId: string;
    amountPaise: number;
  }): Promise<Payout> {
    return this.call('POST', '/internal/payouts', {
      sourceType: 'LOGISTICS_STATEMENT',
      narration: 'FarmX driver payout',
      ...input,
    });
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const { config } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined)
      throw new ServiceUnavailableError('payment-service is not configured');
    let res: Response;
    try {
      res = await fetch(`${config.PAYMENT_SERVICE_URL}${path}`, {
        method,
        headers: {
          [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ServiceUnavailableError('Payments are not reachable; try again shortly', {
        cause: err,
      });
    }
    if (res.ok) return ((await res.json()) as { data: T }).data;
    if (res.status >= 400 && res.status < 500 && res.status !== 401) {
      const e = (
        (await res.json().catch(() => ({}))) as {
          error?: { code?: string; message?: string; details?: unknown };
        }
      ).error;
      throw new AppError(
        (e?.code ?? 'BAD_REQUEST') as ErrorCode,
        e?.message ?? 'Payments refused the request',
        res.status,
        e?.details === undefined ? {} : { details: e.details },
      );
    }
    throw new ServiceUnavailableError(`Payments answered ${String(res.status)}; try again shortly`);
  }
}
