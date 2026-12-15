import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

export const COMPLIANCE_AREA = 'Compliance check';

const any = Joi.object().unknown(true);
const SOD = 'GLOBAL compliance.review; never the person who uploaded the document.';

export const complianceDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) =>
    wmsDoc(aud, COMPLIANCE_AREA, s, p, o);
  return {
    kpis: d('Compliance tab counts + KPI chips', 'fulfilment.view', {
      data: any,
      description:
        'D-78: coverage { coaVerifiedPct, licencesValidPct, rxDocumentedPct } (null = nothing to measure). Pending (incl. flagged), flagged, on hold, approved, rejected; auto-audit SLA (avg created → decided, 30 days). State portal / OCR / WhatsApp are `modules` flags (not integrated).',
    }),
    cases: d('Compliance cases', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description:
        'Card: case no, order, customer, "4 SKUs (2 Restricted)", value, chip (ACTIVE CHECK / RX VERIFIED / PERMIT EXPIRED), SLA, escalation level.',
    }),
    case: d('Case detail (checklist, inspector, notes, documents)', 'fulfilment.view', {
      data: any,
      description:
        'Gate label, customer account code, dispatch cut-off; mandatory checks with legal basis, document no, issuer, validity, verification method, qty label and signed document URLs; inspector; notes; evidence; waivers; whether it can be approved.',
    }),
    ledger: d('Restricted drug ledger', 'fulfilment.view', {
      data: any,
      description:
        "Restricted lines with the proposed FEFO lot and the customer's 30-day totals. Secure zones arrive with the D-56 zone flag (`modules.secureZones`).",
    }),
    evidence: d('Case evidence', 'fulfilment.view', { data: Joi.array().items(any) }),
    document: d('Attach a document to a check', 'fulfilment.manage', {
      data: any,
      errors: [404, 409, 422],
      description:
        'Media receipt (purpose `wms_document`) from media-service; a rejected check goes back to pending.',
    }),
    addEvidence: d('Add extra evidence (scan slip, declaration)', 'fulfilment.manage', {
      status: 201,
      data: Joi.array().items(any),
      errors: [404, 409, 422],
    }),
    checkDecision: d('Verify / reject one check', 'compliance.review', {
      data: any,
      errors: [404, 409, 422],
      description: `${SOD} Reject needs a reason.`,
    }),
    inspector: d('Assign inspector', 'fulfilment.manage', { data: any, errors: [404, 409, 422] }),
    note: d('Add a note', 'fulfilment.view', {
      status: 201,
      data: Joi.array().items(any),
      errors: [404, 422],
    }),
    request: d('Request a document from the customer', 'fulfilment.manage', {
      data: any,
      errors: [404, 409],
      description: 'SMS / in-app today; WhatsApp falls back to SMS until integrated.',
    }),
    decision: d('Approve & release / Hold / Reject', 'compliance.review', {
      data: any,
      errors: [404, 409, 422],
      description: `Approve needs every check verified or waived → FEFO allocation allowed. Reject (reason; not by an uploader) asks order-service to reject (before admin confirmation) or cancel + refund (after); the stock release frees the lots. ${IF_VERSION}`,
    }),
    waiver: d('Waive checks (Form 19)', 'compliance.review', {
      data: any,
      errors: [404, 409, 422],
      description:
        "GLOBAL compliance.review + the reviewer's current TOTP code (step-up; 5 wrong codes → locked 15 min); authorization no + optional receipt; audited.",
    }),
    registry: d('Regulatory registry (rules in force now)', 'fulfilment.view', {
      data: Joi.array().items(any),
      description: 'Per rule key the APPROVED version with the latest effective date that has passed (D-77 W20.06).',
    }),
    rules: d('Licence / Rx rule versions', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: '`state`: IN_FORCE · SCHEDULED (approved, effective later) · SUPERSEDED · DRAFT · PENDING_APPROVAL · REJECTED. Newest first.',
    }),
    rule: d('Rule version', 'fulfilment.view', { data: any, errors: [404] }),
    ruleCreate: d('Draft a rule version', 'compliance.review', {
      status: 201,
      data: any,
      errors: [409, 422],
      description: 'GLOBAL compliance.review. The full rule as it should read from `effectiveFrom` (not in the past). One open draft per key → 409 DRAFT_EXISTS.',
    }),
    rulePatch: d('Edit a draft rule version', 'compliance.review', { data: any, errors: [404, 409, 422], description: `DRAFT only. ${IF_VERSION}` }),
    ruleSubmit: d('Send a rule version for approval', 'compliance.review', { data: any, errors: [404, 409], description: IF_VERSION }),
    ruleApprove: d('Approve a rule version', 'compliance.rule_approve', {
      data: any,
      errors: [404, 409],
      description: `GLOBAL compliance.rule_approve, never the maker. Never retroactive: an effective date that passed while pending becomes now; cases opened earlier keep their checks. ${IF_VERSION}`,
    }),
    ruleReject: d('Reject a rule version', 'compliance.rule_approve', { data: any, errors: [404, 409, 422], description: `Draft or pending; reason required. ${IF_VERSION}` }),
    licences: d('Buyer licence register', 'compliance.review', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: 'Drug licences / permits verified on a case (number + validity), reused on the same buyer\'s later orders while valid (the check opens verified; the case still needs a decision). `state` VALID / EXPIRED (IST date). GLOBAL compliance.review.',
    }),
    auditList: d('Compliance audit trail', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: 'D-78: cases, e-way bills and (callers with every warehouse only) rule changes; from / to IST days (default 30, at most 92), entityType, actorId; page + total. actor.role is not resolved (null).',
    }),
    prescriptions: d('Prescription register', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: 'D-78: VET_RX checks of compliance cases with farm, doctor, Rx ref, validity and product. status VALID (verified / waived, not expired) · EXPIRED · PENDING · REJECTED. farm.code is Future (farm-service).',
    }),
    documents: d('Document register (invoices, challans, e-way bills, LR copies)', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: 'D-78: read-only, newest first, cursor paged. Filters warehouseId, docType, status (ACTIVE | CANCELLED), q (document number), from / to (IST days). Challans belong to the source warehouse.',
    }),
    queue: d('Compliance queue', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: 'One list, newest first: ORD open licence / Rx cases, EWB e-way bills expiring within 24 h, TRF transfer documents waiting for their required e-way number, RTV approved returns to vendor above the e-way threshold. Each row has its last review mark and `reviewTarget` (the targetType for POST /compliance/reviews). E-invoices and credit-note requests are listed by order-service.',
    }),
    review: d('Mark a queue item reviewed', 'compliance.review', {
      status: 201,
      data: any,
      errors: [404, 422],
      description: 'Append-only review mark with remarks (GLOBAL compliance.review).',
    }),
    ewayList: d('E-way bill register', 'fulfilment.view', {
      paginated: true,
      data: Joi.array().items(any),
      meta: PAGE_META,
      description: 'Bills entered for shipments (handover document), stock transfers (transfer document) and returns to vendor (dispatch). `status` ACTIVE · EXPIRING (≤ 24 h) · EXPIRED · CANCELLED; `hoursLeft` for the countdown. A bill is cancelled with its document.',
    }),
    eway: d('E-way bill with history', 'fulfilment.view', { data: any, errors: [404] }),
    ewayPartB: d('Update Part-B (vehicle)', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description: `Transhipment or breakdown: the new vehicle number with a reason, kept in the history. 409 COMPLIANCE_FLAG when a compliance exception is open on the bill. ${IF_VERSION}`,
    }),
    ewayExtend: d('Extend validity', 'logistics.dispatch_assign', {
      data: any,
      errors: [404, 409, 422],
      description: `After extending on the NIC portal: new validity (later than the current one), remaining km, current place, reason. A shipment bill also updates its handover document (dispatch checklist, gate). ${IF_VERSION}`,
    }),
    inspectors: d('Inspectors', 'fulfilment.view', { data: Joi.array().items(any) }),
    inspectorSave: d('Save an inspector', 'compliance.review', { data: any, errors: [422] }),
    auditCsv: d('Export compliance audit log (CSV)', 'fulfilment.view', {
      description: 'Cases with decisions; streamed, CSV-injection safe. 5 per minute.',
    }),
  };
};
