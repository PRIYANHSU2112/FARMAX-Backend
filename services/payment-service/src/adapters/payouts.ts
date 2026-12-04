import { randomBytes } from 'node:crypto';

import { ServiceUnavailableError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';

import type { PaymentConfig } from '../config/index.js';
import { GatewayError, hmacHex, safeEqualHex } from './gateway.js';

/**
 * The payout port (D-67 Phase 6): RazorpayX in prod, a mock in dev / test (refused when
 * APP_ENV=prod). Amounts are integer paise. Bank account numbers pass through to the provider and
 * are never stored or logged (only the last 4 digits are kept).
 */
export type ProviderPayoutStatus =
  | 'queued'
  | 'pending'
  | 'processing'
  | 'processed'
  | 'reversed'
  | 'cancelled'
  | 'failed'
  | 'rejected';

export interface ProviderPayout {
  id: string;
  status: ProviderPayoutStatus;
  /** `status_details.reason` (e.g. `low_balance` while queued). */
  reason: string | null;
  utr: string | null;
  /** Our payout id (sent as `reference_id`). */
  referenceId: string | null;
}

export interface ProviderValidation {
  id: string;
  fundAccountId: string;
  status: 'created' | 'completed' | 'failed';
  accountStatus: 'active' | 'invalid' | null;
  registeredName: string | null;
}

export type PayoutAccount =
  | { type: 'BANK_ACCOUNT'; name: string; ifsc: string; accountNumber: string }
  | { type: 'VPA'; name: string; vpa: string };

export interface IfscInfo {
  bank: string;
  branch: string;
  city: string | null;
}

export interface PayoutProvider {
  readonly name: 'RAZORPAYX' | 'MOCK' | 'OFF';
  createFundAccount(
    referenceId: string,
    account: PayoutAccount,
  ): Promise<{ contactId: string; fundAccountId: string }>;
  /** Penny drop (bank) / VPA check. Often completes later (webhook). */
  validateFundAccount(fundAccountId: string, account: PayoutAccount): Promise<ProviderValidation>;
  createPayout(input: {
    fundAccountId: string;
    amountPaise: number;
    mode: 'IMPS' | 'UPI';
    referenceId: string;
    narration: string;
    idempotencyKey: string;
  }): Promise<ProviderPayout>;
  fetchPayout(providerPayoutId: string): Promise<ProviderPayout>;
  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean;
  ifsc(code: string): Promise<IfscInfo | null>;
}

export interface RzpxPayout {
  id: string;
  status: ProviderPayoutStatus;
  utr?: string | null;
  reference_id?: string | null;
  status_details?: { reason?: string | null } | null;
}
export interface RzpxValidation {
  id: string;
  status: ProviderValidation['status'];
  fund_account?: { id?: string };
  results?: { account_status?: 'active' | 'invalid' | null; registered_name?: string | null };
}

export const toProviderPayout = (p: RzpxPayout): ProviderPayout => ({
  id: p.id,
  status: p.status,
  reason: p.status_details?.reason ?? null,
  utr: p.utr ?? null,
  referenceId: p.reference_id ?? null,
});

export const toProviderValidation = (v: RzpxValidation): ProviderValidation => ({
  id: v.id,
  fundAccountId: v.fund_account?.id ?? '',
  status: v.status,
  accountStatus: v.results?.account_status ?? null,
  registeredName: v.results?.registered_name ?? null,
});

const ifscFetch = async (baseUrl: string, code: string): Promise<IfscInfo | null> => {
  let res: Response;
  try {
    res = await fetch(`${baseUrl.replace(/\/$/, '')}/${encodeURIComponent(code)}`, {
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new GatewayError('IFSC lookup unreachable', true);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new GatewayError(`IFSC lookup ${String(res.status)}`, res.status >= 500);
  const b = (await res.json()) as { BANK?: string; BRANCH?: string; CITY?: string };
  return { bank: b.BANK ?? '', branch: b.BRANCH ?? '', city: b.CITY ?? null };
};

/** RazorpayX REST API (same key id / secret as Razorpay; payouts from RAZORPAYX_ACCOUNT_NUMBER). */
export class RazorpayXPayouts implements PayoutProvider {
  readonly name = 'RAZORPAYX' as const;
  private readonly auth: string;
  private readonly baseUrl: string;

  constructor(
    private readonly config: Pick<
      PaymentConfig,
      | 'RAZORPAY_KEY_ID'
      | 'RAZORPAY_KEY_SECRET'
      | 'RAZORPAY_API_URL'
      | 'RAZORPAYX_ACCOUNT_NUMBER'
      | 'RAZORPAYX_WEBHOOK_SECRET'
      | 'IFSC_API_URL'
    >,
    private readonly logger: Logger,
  ) {
    if (
      config.RAZORPAY_KEY_ID === undefined ||
      config.RAZORPAY_KEY_SECRET === undefined ||
      config.RAZORPAYX_ACCOUNT_NUMBER === undefined ||
      config.RAZORPAYX_WEBHOOK_SECRET === undefined
    )
      throw new Error('RazorpayX keys are not configured');
    this.auth = `Basic ${Buffer.from(`${config.RAZORPAY_KEY_ID}:${config.RAZORPAY_KEY_SECRET}`).toString('base64')}`;
    this.baseUrl = config.RAZORPAY_API_URL.replace(/\/$/, '');
  }

  async createFundAccount(referenceId: string, account: PayoutAccount) {
    const contact = await this.call<{ id: string }>('POST', '/contacts', {
      name: account.name,
      type: 'vendor',
      reference_id: referenceId.slice(0, 40),
    });
    const fa = await this.call<{ id: string }>(
      'POST',
      '/fund_accounts',
      account.type === 'BANK_ACCOUNT'
        ? {
            contact_id: contact.id,
            account_type: 'bank_account',
            bank_account: {
              name: account.name,
              ifsc: account.ifsc,
              account_number: account.accountNumber,
            },
          }
        : { contact_id: contact.id, account_type: 'vpa', vpa: { address: account.vpa } },
    );
    return { contactId: contact.id, fundAccountId: fa.id };
  }

  async validateFundAccount(fundAccountId: string) {
    return toProviderValidation(
      await this.call<RzpxValidation>('POST', '/fund_accounts/validations', {
        account_number: this.config.RAZORPAYX_ACCOUNT_NUMBER,
        fund_account: { id: fundAccountId },
        amount: 100,
        currency: 'INR',
      }),
    );
  }

  async createPayout(input: {
    fundAccountId: string;
    amountPaise: number;
    mode: 'IMPS' | 'UPI';
    referenceId: string;
    narration: string;
    idempotencyKey: string;
  }) {
    return toProviderPayout(
      await this.call<RzpxPayout>(
        'POST',
        '/payouts',
        {
          account_number: this.config.RAZORPAYX_ACCOUNT_NUMBER,
          fund_account_id: input.fundAccountId,
          amount: input.amountPaise,
          currency: 'INR',
          mode: input.mode,
          purpose: 'payout',
          queue_if_low_balance: true,
          reference_id: input.referenceId.slice(0, 40),
          narration: input.narration.slice(0, 30),
        },
        { 'X-Payout-Idempotency': input.idempotencyKey },
      ),
    );
  }

  async fetchPayout(providerPayoutId: string) {
    return toProviderPayout(
      await this.call<RzpxPayout>('GET', `/payouts/${encodeURIComponent(providerPayoutId)}`),
    );
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
    return safeEqualHex(hmacHex(this.config.RAZORPAYX_WEBHOOK_SECRET ?? '', rawBody), signature);
  }

  ifsc(code: string) {
    return ifscFetch(this.config.IFSC_API_URL, code);
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: this.auth,
          ...headers,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      this.logger.warn({ err, path }, 'razorpayx unreachable');
      throw new GatewayError('Payout provider unreachable', true);
    }
    if (res.ok) return (await res.json()) as T;
    const detail = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; description?: string };
    };
    this.logger.warn(
      { status: res.status, code: detail.error?.code, path },
      'razorpayx call failed',
    );
    throw new GatewayError(
      detail.error?.description ?? `Payout provider error ${String(res.status)}`,
      res.status === 429 || res.status >= 500,
      detail.error?.code ?? null,
    );
  }
}

const mockId = (prefix: string) => `${prefix}_mock${randomBytes(7).toString('hex')}`;

/**
 * Dev / test payouts (PAYOUT_PROVIDER=mock; refused when APP_ENV=prod). No money moves.
 * - validation: an account number ending `0000` (or a VPA starting `invalid`) is invalid; a name
 *   containing `MISMATCH` comes back with another registered name;
 * - payouts above MOCK_PAYOUT_BALANCE_PAISE queue with `low_balance`; others are processed at once.
 */
export class MockPayouts implements PayoutProvider {
  readonly name = 'MOCK' as const;
  private readonly payouts = new Map<string, ProviderPayout>();
  private readonly byKey = new Map<string, string>();

  constructor(
    private readonly config: Pick<
      PaymentConfig,
      'MOCK_WEBHOOK_SECRET' | 'MOCK_PAYOUT_BALANCE_PAISE'
    >,
  ) {}

  createFundAccount() {
    return Promise.resolve({ contactId: mockId('cont'), fundAccountId: mockId('fa') });
  }

  validateFundAccount(fundAccountId: string, account: PayoutAccount) {
    const invalid =
      account.type === 'BANK_ACCOUNT'
        ? account.accountNumber.endsWith('0000')
        : account.vpa.startsWith('invalid');
    return Promise.resolve<ProviderValidation>({
      id: mockId('fav'),
      fundAccountId,
      status: 'completed',
      accountStatus: invalid ? 'invalid' : 'active',
      registeredName: invalid
        ? null
        : account.name.includes('MISMATCH')
          ? 'SOMEONE ELSE'
          : account.name,
    });
  }

  createPayout(input: { amountPaise: number; referenceId: string; idempotencyKey: string }) {
    const known = this.byKey.get(input.idempotencyKey);
    const prev = known === undefined ? undefined : this.payouts.get(known);
    if (prev !== undefined) return Promise.resolve(prev);
    const low = input.amountPaise > this.config.MOCK_PAYOUT_BALANCE_PAISE;
    const p: ProviderPayout = {
      id: mockId('pout'),
      status: low ? 'queued' : 'processed',
      reason: low ? 'low_balance' : null,
      utr: low ? null : `MOCKUTR${randomBytes(5).toString('hex').toUpperCase()}`,
      referenceId: input.referenceId,
    };
    this.payouts.set(p.id, p);
    this.byKey.set(input.idempotencyKey, p.id);
    return Promise.resolve(p);
  }

  fetchPayout(providerPayoutId: string) {
    const p = this.payouts.get(providerPayoutId);
    return p === undefined
      ? Promise.reject(new GatewayError('Unknown payout', false, 'BAD_REQUEST_ERROR'))
      : Promise.resolve(p);
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
    return safeEqualHex(this.signWebhook(rawBody), signature);
  }

  /** Tests / dev tools: what RazorpayX would sign. */
  signWebhook(rawBody: Buffer): string {
    return hmacHex(this.config.MOCK_WEBHOOK_SECRET, rawBody);
  }

  ifsc(code: string) {
    return Promise.resolve(
      code === 'XXXX0000000' ? null : { bank: 'Mock Bank', branch: 'Mock Branch', city: 'Eluru' },
    );
  }
}

/** PAYOUT_PROVIDER=off: drivers are paid by hand (logistics manual payouts); every call → 503. */
export class OffPayouts implements PayoutProvider {
  readonly name = 'OFF' as const;
  private off<T>(): Promise<T> {
    return Promise.reject(
      new ServiceUnavailableError('Driver payouts through RazorpayX are off (PAYOUT_PROVIDER=off)'),
    );
  }
  createFundAccount() {
    return this.off<{ contactId: string; fundAccountId: string }>();
  }
  validateFundAccount() {
    return this.off<ProviderValidation>();
  }
  createPayout() {
    return this.off<ProviderPayout>();
  }
  fetchPayout() {
    return this.off<ProviderPayout>();
  }
  verifyWebhookSignature(): boolean {
    return false;
  }
  ifsc() {
    return this.off<IfscInfo | null>();
  }
}
