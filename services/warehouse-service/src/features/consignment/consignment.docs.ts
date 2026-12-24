import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { PAGE_META } from '../../middleware/paging.js';

export const CONSIGNMENT_AREA = 'Vendor stock & title';

const any = Joi.object().unknown(true);
const list = { paginated: true, data: Joi.array().items(any), meta: PAGE_META } as const;
const RULE_STATES = 'DRAFT → PENDING_APPROVAL → ACTIVE → SUPERSEDED; DRAFT / PENDING_APPROVAL → REJECTED.';

export const consignmentDocs = (aud: 'panel' | 'admin') => {
  const d = (s: string, p: string, o: Parameters<typeof wmsDoc>[4] = {}) => wmsDoc(aud, CONSIGNMENT_AREA, s, p, o);
  return {
    rules: d('Ownership rules (versions)', 'vendors.view', {
      ...list,
      description: `W19.02 per vendor × SKU: model SOR / FARMX / JIT, title trigger RESERVATION · DISPATCH · DELIVERY · FULFILMENT (default, BL-10), SOR return window (default 180 days, BL-09). ${RULE_STATES} Filters vendorId, variantId, status (comma list). Newest first, keyset paging. Legal title / GST liability per model: pending client decision.`,
    }),
    rule: d('Ownership rule with history', 'vendors.view', { data: any, errors: [404] }),
    ruleCreate: d('Draft an ownership rule', 'vendors.manage', {
      status: 201,
      data: any,
      errors: [409, 422],
      description: 'GLOBAL vendors.manage. One open draft per vendor × SKU (409 DRAFT_EXISTS).',
    }),
    rulePatch: d('Edit a draft rule', 'vendors.manage', { data: any, errors: [404, 409, 422], description: `DRAFT only. ${IF_VERSION}` }),
    ruleSubmit: d('Send a rule for approval', 'vendors.manage', { data: any, errors: [404, 409], description: IF_VERSION }),
    ruleApprove: d('Approve (activate) a rule', 'vendors.approve', {
      data: any,
      errors: [404, 409],
      description: `GLOBAL vendors.approve, never the maker (403). Takes effect now (never retroactive): the active version becomes SUPERSEDED and the model is copied to the vendor SKU (receipt default). Title events from now on use this rule. ${IF_VERSION}`,
    }),
    ruleReject: d('Reject a rule', 'vendors.approve', { data: any, errors: [404, 409, 422], description: `Reason required. ${IF_VERSION}` }),
    titleEvents: d('Title events', 'inventory.view', {
      ...list,
      description:
        'W19.03 TRANSFER (the shipment reached the rule trigger; realised unit price), REVERSAL (cancelled, or a returned / lost unit decided as good or as the vendor\'s fault), KEPT (D-84: a returned / lost unit FarmX or the carrier pays for; the vendor keeps the sale), LOSS (FarmX-borne write-off or transit loss of SOR / JIT units whose title had not passed; list price snapshot — the vendor is still paid). `borneBy` = VENDOR / FARMX / LOGISTICS. Filters vendorId, warehouseId, kind, reviewed, from / to (IST dates). Newest first, keyset paging. Each new event goes to vendor-service (`warehouse.title_transferred.v1` / `title_reversed.v1`).',
    }),
    timeline: d('Title timeline of a shipment or batch', 'inventory.view', {
      data: any,
      errors: [404, 422],
      description: 'Give exactly one of shipmentId / batchId: shipment steps (released → allocated → dispatched → delivered → fulfilled) with the title events in time order.',
    }),
    titleReview: d('Mark a title event reviewed', 'vendors.manage', {
      data: any,
      errors: [404, 409, 422],
      description: 'Attestation with remarks, once (409 ALREADY_REVIEWED).',
    }),
    ownershipReview: d('Attest the ownership view', 'vendors.manage', {
      status: 201,
      data: any,
      errors: [422],
      description: 'W19.01 confirm modal: append-only review with remarks (network-wide needs GLOBAL vendors.manage).',
    }),
    sorDue: d('SOR returns due', 'inventory.view', {
      ...list,
      description:
        'W19.06 SOR stock per warehouse × vendor × batch (vendorName, sku, productName, batchNo) whose return window (active ownership rule, at most 180 days, counted from the date of the vendor\'s delivery challan: GST section 31(7)) ends within `dueWithin` days (default 30; overdue included): units, available, value (selling price, else MRP), challanDate, dueOn (day 180), returnBy (day 170: the return must be on its way), daysLeft, state OVERDUE / RETURN_NOW / DUE_SOON, alertedAt and the return drafted by the daily job (rtvId). Keyset paging.',
    }),
  };
};
