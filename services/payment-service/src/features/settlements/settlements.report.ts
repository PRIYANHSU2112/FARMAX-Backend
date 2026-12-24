import type { Grid } from '@farmx/common/sheets';

import {
  type GatewaySettlement,
  type GatewaySettlementLine,
  settlementLine,
} from '../../adapters/gateway.js';

/** The file is not a settlement report, or a cell in it cannot be read. */
export class ReportError extends Error {}

export interface ReportedSettlement {
  /** null = the report has no row for the transfer itself: it is what its lines add up to. */
  amountPaise: number | null;
  head: Omit<GatewaySettlement, 'amountPaise'>;
  lines: GatewaySettlementLine[];
}

/** Column names of the two Razorpay reports: "Settlement recon" and "Combined". */
const COLUMNS = {
  entityId: ['entity_id'],
  type: ['type', 'transaction_entity'],
  amount: ['amount'],
  debit: ['debit'],
  credit: ['credit'],
  tax: ['tax'],
  settlementId: ['settlement_id'],
  settledAt: ['settled_at'],
  createdAt: ['created_at', 'entity_created_at'],
  utr: ['settlement_utr'],
  method: ['method', 'payment_method'],
  description: ['description', 'entity_description'],
  disputeId: ['dispute_id'],
} as const;
type Column = keyof typeof COLUMNS;
const NEEDED: readonly Column[] = [
  'entityId',
  'type',
  'amount',
  'debit',
  'credit',
  'tax',
  'settlementId',
  'settledAt',
  'createdAt',
];

/** "1,050.50" → 105050. */
const paiseOf = (text: string, where: string): number => {
  const value = text.replaceAll(',', '').trim();
  if (value === '') return 0;
  const rupees = Number(value);
  if (!Number.isFinite(rupees)) throw new ReportError(`${where}: "${text}" is not an amount`);
  return Math.round(rupees * 100);
};

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
/** Day 0 of the dates Excel stores as numbers. */
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);

/** Report times are India time: 14-07-2026, 29/06/2026 07:34:39, 2026-06-29 07:34:39 or an Excel number. */
const timeOf = (text: string, where: string): Date => {
  const value = text.trim();
  if (/^\d{5}(\.\d+)?$/.test(value))
    return new Date(Math.round(EXCEL_EPOCH + Number(value) * DAY_MS - IST_MS));
  const [day = '', time = '00:00:00'] = value.split(/[ T]/);
  const parts = day.split(/[-/]/);
  const [y, m, d] = parts[0]?.length === 4 ? parts : [parts[2], parts[1], parts[0]];
  const at = new Date(
    `${y ?? ''}-${m ?? ''}-${d ?? ''}T${time.length === 5 ? `${time}:00` : time}Z`,
  );
  if (Number.isNaN(at.getTime())) throw new ReportError(`${where}: "${text}" is not a date`);
  return new Date(at.getTime() - IST_MS);
};

const blank = (text: string): string | null => (text.trim() === '' ? null : text.trim());

/** The settlements in a report downloaded from the Razorpay dashboard. Rows not settled yet are left out. */
export const readReport = (grid: Grid): ReportedSettlement[] => {
  const names = (grid[0] ?? []).map((c) => c.trim().toLowerCase().split(' ')[0] ?? '');
  const at = Object.fromEntries(
    Object.entries(COLUMNS).map(([key, given]) => [
      key,
      names.findIndex((n) => (given as readonly string[]).includes(n)),
    ]),
  ) as Record<Column, number>;
  const missing = NEEDED.filter((c) => at[c] === -1).map((c) => COLUMNS[c][0]);
  if (missing.length > 0)
    throw new ReportError(
      `This is not a Razorpay settlement report: the first row has no column ${missing.join(', ')}`,
    );
  const found = new Map<string, ReportedSettlement>();
  grid.slice(1).forEach((row, i) => {
    const cell = (c: Column) => row[at[c]] ?? '';
    const where = `Row ${String(i + 2)}`;
    const id = blank(cell('settlementId'));
    if (id === null) return;
    let s = found.get(id);
    if (s === undefined) {
      s = {
        amountPaise: null,
        head: {
          id,
          status: 'PROCESSED',
          utr: blank(cell('utr')),
          at: timeOf(cell('settledAt'), where),
        },
        lines: [],
      };
      found.set(id, s);
    }
    const type = cell('type').trim().toLowerCase();
    if (type === 'settlement') {
      s.amountPaise = paiseOf(cell('debit'), where);
      return;
    }
    s.lines.push(
      settlementLine({
        entityId: cell('entityId').trim(),
        type,
        amountPaise: paiseOf(cell('amount'), where),
        debitPaise: paiseOf(cell('debit'), where),
        creditPaise: paiseOf(cell('credit'), where),
        taxPaise: paiseOf(cell('tax'), where),
        at: timeOf(cell('createdAt'), where),
        method: blank(cell('method')),
        description: blank(cell('description')),
        disputeId: blank(cell('disputeId')),
      }),
    );
  });
  return [...found.values()];
};
