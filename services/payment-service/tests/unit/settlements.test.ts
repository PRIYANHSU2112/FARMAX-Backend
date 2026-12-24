import { readSheet, workbook } from '@farmx/common/sheets';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RazorpayGateway } from '../../src/adapters/razorpay.js';
import { ReportError, readReport } from '../../src/features/settlements/settlements.report.js';

const rzp = new RazorpayGateway(
  {
    RAZORPAY_KEY_ID: 'rzp_test_key',
    RAZORPAY_KEY_SECRET: 'key_secret_123',
    RAZORPAY_WEBHOOK_SECRET: 'webhook_secret_123',
    RAZORPAY_API_URL: 'https://api.razorpay.com/v1',
  },
  { warn: () => undefined } as never,
);
/** 14 July 2026, 10:00 in India. */
const AT = 1_783_996_200;

describe('Razorpay settlements', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads every page, and takes the charge from what was really credited', async () => {
    const asked: string[] = [];
    const item = (n: number) => ({
      entity_id: `pay_${String(n)}`,
      type: 'payment',
      debit: 0,
      credit: 97_640,
      amount: 100_000,
      // Fee with GST inside, as the API sends it: not used.
      fee: 2_360,
      tax: 360,
      created_at: AT,
      settlement_id: 'setl_A',
      method: 'upi',
      description: null,
      dispute_id: null,
    });
    const rest = [
      {
        ...item(1001),
        entity_id: 'rfnd_1',
        type: 'refund',
        debit: 50_000,
        credit: 0,
        amount: 50_000,
        tax: 0,
      },
      {
        ...item(1002),
        entity_id: 'adj_1',
        type: 'adjustment',
        debit: 700,
        credit: 0,
        amount: 700,
        tax: 0,
        dispute_id: 'disp_1',
      },
      { ...item(1003), settlement_id: null },
    ];
    vi.stubGlobal('fetch', (url: string) => {
      asked.push(url);
      const first = url.endsWith('skip=0');
      return Promise.resolve(
        Response.json({ items: first ? Array.from({ length: 1000 }, (_, n) => item(n)) : rest }),
      );
    });
    const lines = (await rzp.settlementLines('2026-07-14')).get('setl_A') ?? [];
    expect(asked[0]).toContain(
      '/settlements/recon/combined?year=2026&month=07&day=14&count=1000&skip=0',
    );
    expect(asked).toHaveLength(2);
    expect(lines).toHaveLength(1002);
    expect(lines[0]).toMatchObject({ grossPaise: 100_000, feePaise: 2_000, taxPaise: 360 });
    expect(lines.at(-2)).toMatchObject({ entityId: 'rfnd_1', grossPaise: -50_000, feePaise: 0 });
    expect(lines.at(-1)).toMatchObject({ grossPaise: -700, feePaise: 0, disputeId: 'disp_1' });
  });

  it('lists settlements, the oldest first', async () => {
    const one = (id: string, status: string, at: number) => ({
      id,
      amount: 100,
      status,
      utr: null,
      created_at: at,
    });
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        Response.json({
          items: [
            one('setl_2', 'created', AT + 60),
            one('setl_1', 'processed', AT),
            one('setl_0', 'failed', AT - 60),
          ],
        }),
      ),
    );
    const found = await rzp.settlements(new Date(0), new Date());
    expect(found.map((s) => [s.id, s.status])).toEqual([
      ['setl_0', 'FAILED'],
      ['setl_1', 'PROCESSED'],
      ['setl_2', 'CREATED'],
    ]);
  });
});

const RECON =
  'entity_id,type,debit,credit,amount,currency,fee,tax,on_hold,settled,created_at,settled_at,settlement_id,description,notes,payment_id,arn,settlement_utr,order_id,order_receipt,method,card_network,card_issuer,card_type,dispute_id';

describe('settlement report files', () => {
  it('"Settlement recon" as CSV: the transfer has its own row, dates are India time', () => {
    const [s, ...more] = readReport(
      readSheet(
        Buffer.from(
          [
            RECON,
            'pay_1,payment,0,976.4,"1,000",INR,23.6,3.6,0,1,14-07-2026,29/06/2026 07:34:39,setl_1,Order,,,,UTR1,order_1,,upi,,,,',
            'rfnd_1,refund,100,0,100,INR,0,0,0,1,14-07-2026,29/06/2026 07:34:39,setl_1,,,pay_1,,UTR1,,,,,,,',
            'setl_1,settlement,876.4,0,876.4,INR,0,0,0,1,14-07-2026,29/06/2026 07:34:39,setl_1,,,,,UTR1,,,,,,,',
            'pay_2,payment,0,976.4,1000,INR,23.6,3.6,0,0,14-07-2026,,,,,,,,,,upi,,,,',
          ].join('\n'),
        ),
      ),
    );
    expect(more).toHaveLength(0);
    expect(s?.head).toEqual({
      id: 'setl_1',
      status: 'PROCESSED',
      utr: 'UTR1',
      at: new Date('2026-06-29T02:04:39.000Z'),
    });
    expect(s?.amountPaise).toBe(87_640);
    expect(s?.lines).toMatchObject([
      { entityId: 'pay_1', grossPaise: 100_000, feePaise: 2_000, taxPaise: 360, method: 'upi' },
      { entityId: 'rfnd_1', grossPaise: -10_000, feePaise: 0 },
    ]);
  });

  it('"Combined" as Excel: other names, fee without GST, dates as numbers', () => {
    const file = workbook([
      {
        name: 'Report',
        rows: [
          [
            'transaction_entity',
            'entity_id',
            'amount',
            'currency',
            'fee (exclusive tax)',
            'tax',
            'debit',
            'credit',
            'payment_method',
            'entity_created_at',
            'dispute_id',
            'settlement_id',
            'settled_at',
            'settlement_utr',
          ],
          [
            'payment',
            'pay_9',
            500,
            'INR',
            10,
            1.8,
            0,
            488.2,
            'card',
            46217.5,
            null,
            'setl_9',
            46219.25,
            'UTR9',
          ],
        ],
      },
    ]);
    const [s] = readReport(readSheet(file));
    expect(s).toMatchObject({
      amountPaise: null,
      head: { id: 'setl_9', utr: 'UTR9', at: new Date('2026-07-16T00:30:00.000Z') },
      lines: [{ grossPaise: 50_000, feePaise: 1_000, taxPaise: 180, method: 'card' }],
    });
  });

  it('says what is wrong with another file or cell', () => {
    expect(() => readReport(readSheet(Buffer.from('Date,Narration\n1,2\n')))).toThrow(ReportError);
    expect(() =>
      readReport(
        readSheet(
          Buffer.from(`${RECON}\npay_1,payment,0,x,1,INR,0,0,0,1,14-07-2026,14-07-2026,setl_1`),
        ),
      ),
    ).toThrow('Row 2: "x" is not an amount');
  });
});
