import Joi from 'joi';

import { wmsDoc } from '../../docs/shared.js';

export const CONTROL_AREA = 'Fulfilment control';

const any = Joi.object().unknown(true);
const reason = Joi.object({
  code: Joi.string().example('ASSIGN'),
  label: Joi.string().example('Assign a picker'),
});
const step = Joi.object({
  step: Joi.number().integer().example(1),
  key: Joi.string().example('PREFERRED_NODE'),
  title: Joi.string().example('Nearest C&F node serving the PIN'),
  status: Joi.string().example('SELECTED'),
});
const lot = Joi.object({
  allocationId: Joi.string(),
  lineNo: Joi.number().integer(),
  variantId: Joi.string(),
  sku: Joi.string().allow(null),
  name: Joi.string().allow(null).example('Lasota IB vaccine'),
  packLabel: Joi.string().allow(null).example('1000 doses vial'),
  imageUrl: Joi.string().allow(null),
  qty: Joi.number().integer().example(4),
  picked: Joi.number().integer().example(0),
  bin: Joi.object({
    id: Joi.string(),
    code: Joi.string().allow(null).example('C-02-03'),
    zone: Joi.string().allow(null),
    rack: Joi.string().allow(null),
  }).allow(null),
  pallet: Joi.string().allow(null).example('PLT-2612-0007'),
  batchId: Joi.string(),
  batchNo: Joi.string().allow(null).example('LB2611A'),
  expiryDate: Joi.string().allow(null).example('2027-03-31'),
  daysLeft: Joi.number().integer().allow(null),
  expiryColour: Joi.string().valid('GREEN', 'AMBER', 'RED', 'GREY'),
  quality: Joi.string().allow(null).example('RELEASED'),
  isFefo: Joi.boolean(),
});
const plan = Joi.object({
  shipmentId: Joi.string(),
  shipmentNo: Joi.string().example('SHP-2612-0042'),
  status: Joi.string().example('ALLOCATED'),
  priority: Joi.string().example('STANDARD'),
  deadlineAt: Joi.string().allow(null),
  holdActive: Joi.boolean(),
  deliveryType: Joi.string().example('STANDARD'),
  order: any,
  warehouse: Joi.object({ id: Joi.string(), code: Joi.string(), name: Joi.string() }).allow(null),
  suggestedPicker: Joi.object({
    userId: Joi.string(),
    name: Joi.string().allow(null),
    openTasks: Joi.number().integer(),
  }).allow(null),
  packs: Joi.number().integer().example(12),
  lines: Joi.array().items(lot),
  actions: Joi.object({ assign: Joi.boolean() }),
});
const docRef = Joi.object({
  id: Joi.string(),
  docType: Joi.string().valid('EWAY_BILL', 'LR_COPY'),
  refNo: Joi.string().example('331004567890'),
  validUntil: Joi.string().allow(null),
  status: Joi.string().valid('ACTIVE', 'CANCELLED'),
  note: Joi.string().allow(null),
  fileUrl: Joi.string().allow(null).description('Signed read URL (ACTIVE documents only).'),
  createdBy: Joi.string(),
  createdAt: Joi.string(),
  cancelledAt: Joi.string().allow(null),
  cancelReason: Joi.string().allow(null),
});
export const documents = Joi.object({
  shipmentId: Joi.string(),
  shipmentNo: Joi.string(),
  orderId: Joi.string(),
  orderNo: Joi.string(),
  status: Joi.string(),
  payment: Joi.object({
    type: Joi.string().valid('PREPAID'),
    label: Joi.string().example('Prepaid · Paid in full'),
    status: Joi.string().example('PAID'),
    verified: Joi.boolean(),
    paidAt: Joi.string().allow(null),
    method: Joi.string().allow(null),
    instrument: Joi.string().allow(null).example('upi'),
    refMasked: Joi.string().allow(null).example('pay_••••7Q2'),
    outstandingPaise: Joi.number().integer().example(0),
    receiptUrl: Joi.string().allow(null),
  }),
  invoice: Joi.object({
    status: Joi.string().valid('PENDING', 'ISSUED', 'UPDATING', 'FAILED', 'NOT_ISSUED'),
    invoiceAt: Joi.string().valid('CONFIRMATION', 'READY_TO_DISPATCH', 'GATE_OUT'),
    docNo: Joi.string().allow(null).example('FX/2627/000123'),
    issuedAt: Joi.string().allow(null),
    replacedDocNo: Joi.string().allow(null),
    error: Joi.string().allow(null),
    errorAt: Joi.string().allow(null),
    pdfPath: Joi.string().allow(null),
    canRetry: Joi.boolean(),
  }),
  draft: Joi.object({
    status: Joi.string()
      .valid('NOT_USED', 'NOT_READY', 'PENDING', 'READY', 'FAILED')
      .description(
        'Sale + purchase draft of accounting; without READY the gate refuses the goods.',
      ),
    error: Joi.string().allow(null).example('No vendor rate for VAC-IBD-1000'),
  }),
  einvoice: Joi.object({
    status: Joi.string()
      .valid('NOT_REQUIRED', 'NO_INVOICE', 'NOT_ENTERED', 'ENTERED', 'UNKNOWN')
      .description(
        'Asked for only when the setting `fulfilment.requireIrn` is on and the buyer has a GSTIN. UNKNOWN = order-service did not answer.',
      ),
    irn: Joi.string().allow(null),
    ackNo: Joi.string().allow(null),
    ackDate: Joi.string().allow(null),
  }),
  block: Joi.object({
    reason: Joi.string()
      .valid(
        'ON_HOLD',
        'INVOICE_VOIDING',
        'INVOICE_NOT_READY',
        'INVOICE_FAILED',
        'DRAFT_FAILED',
        'INVOICE_OLD_MONTH',
        'IRN_MISSING',
        'EWAY_BILL_MISSING',
      )
      .example('EWAY_BILL_MISSING'),
    message: Joi.string().example('Enter its e-way bill number'),
  })
    .allow(null)
    .description('Why a READY_TO_DISPATCH shipment cannot leave yet; the gate checks again.'),
  deliveryNote: Joi.object({
    status: Joi.string().example('AVAILABLE'),
    pdfPath: Joi.string().allow(null).example('/fulfilment/shipments/0190…/manifest.pdf'),
  }),
  ewayBill: Joi.object({
    required: Joi.boolean().description('Shipment value above `EWAY_BILL_THRESHOLD_PAISE`.'),
    status: Joi.string().valid('NOT_REQUIRED', 'NOT_ENTERED', 'ENTERED', 'EXPIRED'),
    thresholdPaise: Joi.number().integer(),
    docId: Joi.string().allow(null),
    refNo: Joi.string().allow(null).example('331004567890'),
    validUntil: Joi.string().allow(null),
  }),
  lrCopy: docRef.allow(null),
  references: Joi.array()
    .items(docRef)
    .description('Every entry, newest first (cancelled ones too).'),
});
const opsRow = Joi.object({
  shipmentId: Joi.string(),
  shipmentNo: Joi.string(),
  orderId: Joi.string(),
  orderNo: Joi.string(),
  customerName: Joi.string().allow(null),
  status: Joi.string(),
  priority: Joi.string(),
  value: Joi.string().example('31250.00'),
  units: Joi.number().integer(),
  slaDueAt: Joi.string().allow(null),
  atRisk: Joi.boolean(),
  highValue: Joi.boolean(),
  delayed: Joi.boolean(),
});

const SCOPE =
  '`warehouseId` limits to one warehouse (404 outside scope); without it, every warehouse in scope.';

/** D-75 fulfilment control (05.01, 05.04, 05.06, 05.07, 05.20). */
export const controlDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, CONTROL_AREA, s, p, o);
  return {
    summary: d('05.01 control overview', 'fulfilment.view', {
      data: Joi.object({
        range: Joi.object({ from: Joi.string(), to: Joi.string() }),
        kpis: Joi.object({
          prepaidOrders: Joi.number().integer().example(42),
          autoAllocated: Joi.number().integer().example(37),
          readyToPick: Joi.number().integer().example(9),
          dispatchDueToday: Joi.number().integer().example(14),
        }),
        rules: Joi.object({
          autoAllocate: Joi.boolean(),
          invoiceAt: Joi.string(),
          paymentType: Joi.string().example('PREPAID_ONLY'),
          steps: Joi.array().items(step),
        }),
        latestPlan: plan.allow(null),
        needsAction: Joi.array().items(any.keys({ reason })),
      }),
      errors: [404, 422],
      description: `KPIs over \`from\`..\`to\` (IST days, default today): prepaid orders received and auto-allocated (daily counters); ready to pick (ALLOCATED + ASSIGNED, live) and dispatch due before the end of today (live). Rule steps (vendor fulfilment = NOT_AVAILABLE, Future). \`latestPlan\` = newest ALLOCATED shipment's pick plan (no picker suggestion; open the pick plan for that). \`needsAction\` = 10 most urgent RELEASED / ALLOCATED shipments with the blocking reason. ${SCOPE}`,
    }),
    allocation: d('05.06 auto allocation decision', 'fulfilment.view', {
      data: any.keys({ steps: Joi.array().items(step) }),
      errors: [404],
      description:
        'Per shipment: the chosen node (C&F depot or mother warehouse) with units / allocated / state and why; the fallback steps (step 3 vendor fulfilment = NOT_AVAILABLE, Future); the FEFO stock policy (states never allocated).',
    }),
    documents: d('05.04 payment & documents', 'fulfilment.view', {
      data: documents,
      errors: [404],
      description:
        'Prepaid payment block (receipt link = Future). Invoice status from the shipment cache (order-service is asked only for the IRN): PENDING (being issued), ISSUED, UPDATING (lines changed; credit note + new invoice on the way), FAILED (`error`; retry), NOT_ISSUED (gate-out warehouses / not yet allocated). Delivery note = NOT_AVAILABLE until P3. E-way bill required above `thresholdPaise` (shipment value); reference entry is P4.',
    }),
    invoice: d('Issue / retry the invoice and its draft', 'fulfilment.manage', {
      data: documents,
      errors: [404, 409],
      description:
        'Clears `invoiceError` and queues the order’s invoice job (runs in the background; idempotent — order-service replays the same lines). After the month-end cut-off it also means "leaves today". 409 INVALID_STATE outside ALLOCATED → READY_TO_DISPATCH (only READY_TO_DISPATCH when the warehouse invoices there); 409 INVOICE_AT_GATE_OUT when the warehouse invoices at gate-out. Audited.',
    }),
    monthEnd: d('Month end: invoiced shipments still here', 'fulfilment.view', {
      data: Joi.array().items(
        Joi.object({
          warehouseId: Joi.string(),
          warehouseName: Joi.string(),
          month: Joi.string().example('2026-12'),
          lastDay: Joi.boolean(),
          paused: Joi.boolean().description(
            'After the cut-off only an invoice asked for by a person.',
          ),
          voiding: Joi.boolean().description('From 23:30: what has not left is voided.'),
          cutoff: Joi.string().example('20:00'),
          shipments: Joi.array().items(
            Joi.object({
              id: Joi.string(),
              shipmentNo: Joi.string(),
              orderId: Joi.string(),
              warehouseId: Joi.string(),
              invoiceDocNo: Joi.string(),
              invoiceIssuedAt: Joi.string(),
              invoiceMonth: Joi.string().allow(null).example('2026-12'),
              late: Joi.boolean().description(
                'Its month is over: credit note and new invoice fall in this month.',
              ),
            }),
          ),
        }),
      ),
      errors: [404],
      description:
        'D-84, warehouses that invoice at READY_TO_DISPATCH. On the last day of a month: every invoiced shipment that has not left. On other days: only invoices of an earlier month that are not voided yet.',
    }),
    monthEndRun: d('Month end: run now', 'fulfilment.manage', {
      data: Joi.object({
        voided: Joi.number().integer(),
        failed: Joi.array().items(
          Joi.object({
            shipmentId: Joi.string(),
            shipmentNo: Joi.string(),
            warehouseId: Joi.string(),
            error: Joi.string(),
          }),
        ),
      }),
      errors: [404, 422],
      description:
        'The job that runs every 5 minutes, at once for one warehouse. From 23:30 on the last day it voids every undispatched invoice; at any other time only invoices of an earlier month. Safe to repeat.',
    }),
    pickPlan: d('05.07 auto pick plan', 'fulfilment.view', {
      data: plan,
      errors: [404],
      description:
        'Suggested picker = active PICKING member with the fewest open tasks. One row per allocated lot: bin, pallet (D-74 label chain; null when the units are not palletised), batch, expiry colour, quality state, pack label, image.',
    }),
    assign: d('05.07 Confirm & assign', 'fulfilment.manage', {
      data: Joi.object({ task: any, plan }),
      errors: [404, 409, 422],
      description:
        'Accepts the auto plan: PICK_PACK task + ASSIGNED, `warehouseConfirmedAt/By` stamped, the picker notified (warehouse.user_notice.v1). `assigneeUserId` defaults to the suggested picker; it must be an active member (422 NOT_A_MEMBER / NO_PICKER). One task under concurrent calls (409 ALREADY_ASSIGNED / NOT_ALLOCATED). `Idempotency-Key` replays the first answer for 24 h.',
      requestExample: {
        assigneeUserId: '019a0000-0000-7000-8000-000000000001',
        priority: 'PRIORITY',
      },
    }),
    opsOrders: d('05.20 priority orders', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(opsRow),
      meta: Joi.object({
        nextCursor: Joi.string().allow(null),
        limit: Joi.number().integer(),
        counts: Joi.object({
          all: Joi.number().integer(),
          priority: Joi.number().integer(),
          highValue: Joi.number().integer(),
          delayed: Joi.number().integer(),
        }).allow(null),
        highValuePaise: Joi.number().integer(),
      }),
      errors: [404, 422],
      description: `Open shipments (released → ready), soonest SLA first, keyset on (slaDueAt, id). Tabs: all, priority, high_value (value ≥ \`fulfilment.highValuePaise\`), delayed (at risk or past SLA). \`meta.counts\` (first page only) = tab badges. ${SCOPE}`,
    }),
  };
};
