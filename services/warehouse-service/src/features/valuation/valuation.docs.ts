import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

export const VALUATION_AREA = 'Valuation & costing';

const any = Joi.object().unknown(true);

export const valuationDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, VALUATION_AREA, s, p, o);
  return {
    periods: d('Valued months', 'inventory.view', { data: Joi.array().items(any), description: 'Last 24 months with a run: status DRAFT → REVIEWED → LOCKED, method, who reviewed / locked.' }),
    summary: d('Month valuation summary', 'inventory.view', {
      data: any,
      errors: [404],
      description:
        'FarmX-owned stock only: WAC (periodic) and FIFO values side by side, `headline` per the month method, units, basis coverage % and units without any cost (NOT_AVAILABLE), per warehouse. Cost = PO line price excl. GST + landed charges split by value; first run = average of all costed receipts.',
    }),
    snapshots: d('Valuation per SKU', 'inventory.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: 'Per warehouse × SKU of a month: qty, receipts in the month, WAC unit / value, FIFO value, costBasis WAC · PO_PRICE · NONE, units without basis. `missing=true` = only rows without a basis. Keyset paging.',
    }),
    run: d('Value a month (re-run until locked)', 'settlements.approve', {
      data: any,
      errors: [409, 422],
      description: 'GLOBAL settlements.approve. Re-running a DRAFT or REVIEWED month replaces it (back to DRAFT); LOCKED → 409 PERIOD_LOCKED. The daily job values the previous month on the 1st (04:00 IST).',
    }),
    review: d('Mark a month reviewed', 'settlements.approve', { data: any, errors: [404, 409], description: `DRAFT → REVIEWED (GLOBAL settlements.approve). ${IF_VERSION}` }),
    lock: d('Lock a month', 'settlements.approve', {
      data: any,
      errors: [404, 409],
      description: `REVIEWED → LOCKED by a second finance user (the reviewer gets 403). A locked month never changes. ${IF_VERSION}`,
    }),
    charges: d('Landed charges of a receiving', 'inventory.view', { data: Joi.array().items(any), errors: [404] }),
    chargeAdd: d('Add a landed charge', 'inventory.receive', {
      status: 201,
      data: Joi.array().items(any),
      errors: [404, 409, 422],
      description: 'FREIGHT · HANDLING · INSURANCE · OTHER in paise, before the GRN is posted (409 RECEIVING_CLOSED after). Split over the PO lines by value in the valuation.',
    }),
  };
};
