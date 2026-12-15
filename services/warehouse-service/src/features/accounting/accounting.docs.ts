import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

export const ACCOUNTING_AREA = 'Supplier invoices';

const any = Joi.object().unknown(true);
const DETAIL =
  'Returns id, docNo SI-YYMM-####, warehouseId, receivingId, rcvNo, grnNos, vendor, invoiceNo, invoiceDate, taxablePaise, taxPaise, totalPaise, grnValuePaise (GRN accepted × PO rate; null without PO rates), valueDiffPaise, hasDiscrepancy, lines [{variantId, sku, name, grnQty, invoiceQty, qtyDiff, poRatePaise, ratePaise, rateDiffPaise, amountPaise}], documents [{mime, sizeBytes, fileName, url (5 min)}], history [{action CAPTURED | RESUBMITTED | VERIFIED | POSTED | REJECTED, by, at, note}], status PENDING | VERIFIED | POSTED | REJECTED, decision fields, version.';

export const accountingDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, ACCOUNTING_AREA, s, p, o);
  return {
    list: d('Supplier invoice ledger', 'inventory.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META.keys({
        summary: Joi.object({
          byStatus: Joi.object().pattern(Joi.string(), Joi.number().integer()),
          pendingInvoice: Joi.number().integer().description('Posted vendor GRNs without a live invoice'),
        }),
      }),
      description:
        'D-78 N44 (D5). Document ledger, newest first: id, docNo, rcvNo, grnNos, vendorName, invoiceNo, invoiceDate, totalPaise, hasDiscrepancy, status, capturedAt, version. Filters warehouseId, status, q. Numbered pages with an exact total, up to 500 rows deep. meta.summary = status donut + pending-invoice KPI (ignores status / q).',
    }),
    get: d('Supplier invoice', 'inventory.view', { data: any, description: `D-78 N45 (D5). ${DETAIL}` }),
    capture: d('Capture the supplier invoice of a GRN', 'inventory.receive', {
      status: 201,
      data: any,
      errors: [404, 409, 422],
      description: `D-78 N46 (D5). Idempotency-Key required. The GRN must be posted (409 GRN_NOT_POSTED) and the receiving must have a vendor (409 NO_VENDOR). Lines are matched against GRN accepted units and PO rates; a GRN product left out counts as a quantity difference. One live invoice per GRN (409 INVOICE_EXISTS) and per vendor invoice number (409 DUPLICATE_INVOICE); a REJECTED invoice is captured again on the same record. ${DETAIL}`,
    }),
    verify: d('Verify a supplier invoice', 'accounting.verify', {
      data: any,
      errors: [404, 409, 422],
      description: 'D-78 N47 (D5). PENDING → VERIFIED. Not by the capturer (409 SAME_USER). A note is required when the invoice does not match the GRN. expectedVersion (409 VERSION_CONFLICT).',
    }),
    approve: d('Approve & post a supplier invoice', 'accounting.post', {
      data: any,
      errors: [404, 409, 422],
      description: 'D-78 N48 (D5). VERIFIED → POSTED. Not by the capturer (409 SAME_USER). expectedVersion (409 VERSION_CONFLICT). Vendor payables stay with D-77 settlement (title events); posting does not pay.',
    }),
    reject: d('Reject a supplier invoice', 'accounting.verify', {
      data: any,
      errors: [404, 409, 422],
      description: 'D-78 N49 (D5). PENDING | VERIFIED → REJECTED with a reason (5–500). Not by the capturer. The warehouse then captures it again (N46).',
    }),
  };
};
