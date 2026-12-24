import { istDay } from '../../shared/clock.js';
import { gstSplit } from '../../shared/gst.js';
import type { Leg } from '../ledger/index.js';
import { CannotPost } from './sync.context.js';
import type { IssueInput } from './sync.repository.js';
import type {
  GatewayAttention,
  GatewaySummary,
  SettlementRow,
  SyncSource,
  UnmatchedSettlementLine,
} from './sync.types.js';

const NAME: Record<string, string> = { RAZORPAY: 'Razorpay', MOCK: 'Test gateway' };
/** Razorpay is registered in Karnataka. */
const GATEWAY_STATE = '29';

const inr = (paise: number) => `₹${(Math.abs(paise) / 100).toLocaleString('en-IN')}`;

/**
 * One bank transfer of the gateway: many payments, less refunds, its charges and the GST on them. What
 * a dispute or a correction took stays in Razorpay clearing until finance books what it was for.
 */
export const settlements: SyncSource<SettlementRow> = {
  key: 'gateway',
  name: 'Razorpay settlements',
  service: 'payment',
  path: '/internal/payments/settlements/accounting',
  subject: (s) => `Razorpay settlement ${s.providerSettlementId}`,
  async apply(ctx, s) {
    const [key, undoKey] = [`gw:${s.id}`, `gwr:${s.id}`];
    const no = s.providerSettlementId.slice(0, 40);
    const date = istDay(new Date(s.settledAt));
    const name = NAME[s.provider] ?? s.provider;
    const grossPaise = s.paymentsPaise + s.refundsPaise + s.otherPaise;
    const gstin = s.taxPaise === 0 ? null : ctx.gstinOf(null);
    const legs = (sign: 1 | -1): Leg[] => [
      { account: 'BANK', dr: sign * s.amountPaise },
      { account: 'GATEWAY_CHARGES', dr: sign * s.feePaise },
      { account: 'INPUT_GST_PENDING', dr: sign * s.taxPaise, gstin },
      { account: 'GATEWAY_CLEARING', cr: sign * grossPaise },
    ];
    const undone = s.status === 'FAILED' && (await ctx.isPosted(key));
    if (s.status === 'PROCESSED') {
      if (grossPaise - s.feePaise - s.taxPaise !== s.amountPaise)
        throw new CannotPost(
          `Its payments, refunds and charges add up to ${inr(grossPaise - s.feePaise - s.taxPaise)}, but ${inr(s.amountPaise)} was paid. Read it again, or upload the settlement report (Banking page)`,
        );
      if (await ctx.isPosted(undoKey))
        throw new CannotPost(
          'The bank refused this transfer before and has it now: book it with a manual journal',
        );
      ctx.post({
        key,
        type: 'GATEWAY',
        no,
        date,
        text: `${name} settled ${String(s.paymentsCount)} payments${s.refundsCount === 0 ? '' : ` less ${String(s.refundsCount)} refunds`}, UTR ${s.utr ?? '–'}`,
        legs: legs(1),
      });
    } else if (undone)
      ctx.post({
        key: undoKey,
        type: 'GATEWAY',
        no,
        date: istDay(new Date(s.updatedAt)),
        text: `${name} settlement ${no} refused by the bank`,
        legs: legs(-1),
      });

    const part = (description: string, paise: number, qty?: number) =>
      paise === 0 && !qty ? [] : [{ description, qty, taxablePaise: paise, totalPaise: paise }];
    await ctx.doc({
      type: 'SETTLEMENT',
      refId: s.id,
      docNo: no,
      docDate: date,
      status: s.status,
      partyName: name,
      gstin,
      section: s.source,
      taxablePaise: s.feePaise,
      ...gstSplit(s.taxPaise, GATEWAY_STATE, gstin),
      totalPaise: s.amountPaise,
      lines: [
        ...part('Payments of customers', s.paymentsPaise, s.paymentsCount),
        ...part('Refunds', s.refundsPaise, s.refundsCount),
        ...part('Disputes and corrections', s.otherPaise, s.otherCount),
        ...part('Charges', -s.feePaise),
        ...part('GST on the charges', -s.taxPaise),
      ],
      reference: s.utr,
      meta: { keys: undone ? [undoKey] : [], provider: s.provider, grossPaise },
      postKey: key,
    });
  },
};

const whatItIs = (l: UnmatchedSettlementLine): string => {
  if (l.expectedPaise !== null)
    return `${l.entityId}: Razorpay settled ${inr(l.grossPaise)}, our record says ${inr(l.expectedPaise)}`;
  if (l.type === 'payment' || l.type === 'refund')
    return `Razorpay settled a ${l.type} we do not know: ${l.entityId}, ${inr(l.grossPaise)}`;
  return `Razorpay ${l.grossPaise < 0 ? 'took off' : 'added'} ${inr(l.grossPaise)}: ${l.disputeId === null ? l.type : `dispute ${l.disputeId}`}`;
};

/** What finance must ask Razorpay about, or explain with a journal. */
export const gatewayIssues = (
  sum: GatewaySummary,
  { unmatched, failed }: GatewayAttention,
): Omit<IssueInput, 'kind'>[] => [
  ...(['payments', 'refunds'] as const)
    .filter((what) => sum[what].lateCount > 0)
    .map((what) => ({
      refKey: `late:${what}`,
      subject: `${String(sum[what].lateCount)} ${what} not settled for more than ${String(sum.lateAfterDays)} days`,
      detail: `${inr(sum[what].latePaise)}, the oldest from ${sum[what].oldestAt === null ? '–' : istDay(new Date(sum[what].oldestAt))}. Razorpay settles in about 2 working days. Read the settlements again on the Banking page; if they are not there, ask Razorpay.`,
    })),
  ...unmatched.map((l) => ({
    refKey: `${l.settlementNo}:${l.entityId}`,
    subject: whatItIs(l),
    detail: `Settlement ${l.settlementNo} of ${istDay(new Date(l.settledAt))}. ${l.description === null ? '' : `${l.description}. `}The difference stays in Razorpay clearing until a manual journal says what it was for; then close this item with a note.`,
  })),
  ...failed.map((s) => ({
    refKey: `failed:${s.providerSettlementId}`,
    subject: `The bank refused settlement ${s.providerSettlementId}`,
    detail: `${inr(s.amountPaise)} of ${istDay(new Date(s.settledAt))}. Razorpay sends the money again with a later settlement. Ask them if it is not here after 2 working days.`,
  })),
];
