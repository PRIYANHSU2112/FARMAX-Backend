import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_ADMIN, AUTH_CUSTOMER } from '../../docs/shared.js';
import { CALLS_TAG } from '../experts/index.js';
import { CHANNELS } from '../options/index.js';
import { DISPOSITIONS, LEAD_STATUSES } from './bookings.rules.js';

export const VENDOR_LEADS_TAG = 'Vendor Leads';
export const VENDOR_REPS_TAG = 'Vendor Rep Availability';
export const FIELD_TAG = 'Vendor Field App';
export const ADMIN_LEAD_DESK_TAG = 'Admin Sales Lead Desk';

const AUTH_VENDOR =
  'Bearer access token of a `VENDOR` portal user with full scope and the vendor permission below at the vendor in `X-Vendor-Id` (or their only vendor). Every record is filtered by that vendor: another vendor\'s id answers 404. Field executives (`vendor_leads.field` without `vendor_leads.manage`) see only the leads assigned to them.';
const AUTH_FIELD = 'Bearer access token of a `VENDOR` user with an active rep profile at that vendor (`vendor_leads.field`). Only the rep\'s own leads, calls and orders.';
const IDEMPOTENT = { 'Idempotency-Key': { description: 'Required. 8–64 chars [A-Za-z0-9_-]; a replay returns the first answer.', required: true } };
const VENDOR_HEADER = { 'X-Vendor-Id': { description: 'Vendor to act for, when the user belongs to more than one.' } };

const iso = Joi.date().iso();
const dec = Joi.string().example('1250.00');

const bookingSchema = Joi.object({
  bookingId: Joi.string().guid(),
  code: Joi.string().allow(null).example('SC-000123'),
  status: Joi.string().example('CONFIRMED'),
  channel: Joi.string().valid(...CHANNELS),
  language: Joi.string().example('te'),
  startAt: iso,
  endAt: iso,
  product: Joi.object({ id: Joi.string().guid(), name: Joi.string().allow(null) }),
  quantity: Joi.number().integer().allow(null),
  quantityUnit: Joi.string().allow(null),
  ackDueAt: iso.allow(null),
  acknowledgedAt: iso.allow(null),
  expert: Joi.object().allow(null).description('Expert card (name, photo, rating); never the user id or vendor'),
}).meta({ className: 'CallBooking' });

const holdSchema = Joi.object({
  holdId: Joi.string().guid(),
  startAt: iso,
  endAt: iso,
  holdExpiresAt: iso,
  expert: Joi.object().allow(null),
}).meta({ className: 'CallHold' });

const leadRow = {
  leadId: Joi.string().guid(),
  leadNo: Joi.string().example('SC-000123'),
  score: Joi.number().integer().example(78),
  tier: Joi.string().valid('SQL', 'MQL', 'ENQUIRY').allow(null),
  farmBand: Joi.string().example('10k–25k birds'),
  productId: Joi.string().guid(),
  product: Joi.string(),
  territory: Joi.string().example('ELR'),
  channel: Joi.string().valid('VOICE', 'VIDEO', 'FARM_VISIT'),
  slot: iso,
  repId: Joi.string().guid(),
  rep: Joi.string().allow(null),
  status: Joi.string().valid(...LEAD_STATUSES),
  slaDueAt: iso.allow(null).description('End of the 2-working-hour clock; null once acknowledged'),
  needsAttention: Joi.boolean().description('No rep could take it (leave without a free back-up)'),
};
const leadRowSchema = Joi.object(leadRow).meta({ className: 'VendorLeadRow' });

const callSchema = Joi.object({
  callId: Joi.string().guid(),
  state: Joi.string().valid('DIALING', 'RINGING', 'CONNECTED', 'ENDED', 'FAILED'),
  startedAt: iso.allow(null),
  endedAt: iso.allow(null),
  dispositionLogged: Joi.boolean(),
}).meta({ className: 'VendorLeadCall' });

const leadDetailSchema = Joi.object({
  ...leadRow,
  enquiry: Joi.string().example('500 doses · Within a week · Price · “Need cold chain to Eluru”'),
  quantity: Joi.number().integer(),
  language: Joi.string(),
  scoreParts: Joi.array().items(Joi.object({ label: Joi.string(), points: Joi.number().integer() })),
  consent: Joi.object({ calls: Joi.boolean(), recording: Joi.boolean(), whatsapp: Joi.boolean() }),
  timeline: Joi.array().items(Joi.object({ at: iso, title: Joi.string(), by: Joi.string().allow(null), note: Joi.string() })),
  escalation: Joi.array().items(Joi.object({ level: Joi.string(), at: iso, done: Joi.boolean() })),
  call: callSchema.allow(null),
  disposition: Joi.string().valid(...DISPOSITIONS).allow(null),
  variantId: Joi.string().guid().allow(null),
  pack: Joi.string().allow(''),
  priceTiers: Joi.array().items(Joi.object({ minQty: Joi.number().integer(), price: dec })).description('Published prices of the pack: nobody types a price'),
  orderId: Joi.string().guid().allow(null),
}).meta({ className: 'VendorLeadDetail' });

const repWeekSchema = Joi.object({
  weekStart: Joi.string().example('2026-12-14'),
  reps: Joi.array().items(
    Joi.object({
      repId: Joi.string().guid(),
      name: Joi.string(),
      active: Joi.boolean(),
      onDuty: Joi.boolean(),
      dailyCap: Joi.number().integer(),
      callTypes: Joi.array().items(Joi.string().valid('VOICE', 'VIDEO', 'FARM_VISIT')),
      pinCodes: Joi.array().items(Joi.string()),
      backupRepId: Joi.string().guid().allow(null),
      backupRep: Joi.string().allow(null),
      windows: Joi.array().items(Joi.object({ weekday: Joi.number().integer().description('0 = Sunday'), start: Joi.string().example('09:00'), end: Joi.string().example('13:00') })),
      slots: Joi.array().items(
        Joi.object({ slotId: Joi.string(), date: Joi.string(), start: Joi.string(), end: Joi.string(), state: Joi.string().valid('BOOKED', 'OPEN', 'VISIT', 'BLOCKED'), label: Joi.string().allow(null) }),
      ),
    }),
  ),
}).meta({ className: 'VendorRepWeek' });

const assistedSchema = Joi.object({
  assistedOrderId: Joi.string().guid(),
  status: Joi.string().valid('DRAFT', 'OTP_SENT', 'CONFIRMED', 'CANCELLED'),
  product: Joi.string(),
  pack: Joi.string().allow(null),
  quantity: Joi.number().integer(),
  unitPrice: dec,
  total: dec,
  rxCovered: Joi.boolean(),
  rxNote: Joi.string().allow(null),
  node: Joi.string(),
  deliveryWindow: Joi.string(),
  otpSentAt: iso.allow(null),
  orderId: Joi.string().guid().allow(null),
  orderNo: Joi.string().allow(null),
}).meta({ className: 'VendorAssistedOrder' });

const disputeSchema = Joi.object({
  disputeId: Joi.string().guid(),
  leadId: Joi.string().guid(),
  leadNo: Joi.string(),
  reason: Joi.string().example('NOT_A_FARMER'),
  note: Joi.string().allow(null, ''),
  status: Joi.string().valid('OPEN', 'UNDER_REVIEW', 'ACCEPTED', 'REJECTED'),
  raisedAt: iso,
  decidedAt: iso.allow(null),
  decisionNote: Joi.string().allow(null),
}).meta({ className: 'VendorLeadDispute' });

const funnelSchema = Joi.object({
  month: Joi.string().example('2026-12'),
  stages: Joi.array().items(Joi.object({ label: Joi.string(), value: Joi.number().integer() })),
  reps: Joi.array().items(Joi.object({ repId: Joi.string().guid(), rep: Joi.string(), leads: Joi.number().integer(), ackInSla: Joi.number().integer(), converted: Joi.number().integer(), slaRate: Joi.number() })),
  dispositions: Joi.array().items(Joi.object({ disposition: Joi.string().valid(...DISPOSITIONS), share: Joi.number() })),
  callTypes: Joi.array().items(Joi.object({ type: Joi.string(), count: Joi.number().integer() })),
}).meta({ className: 'VendorLeadFunnel' });

const vendorDoc = (summary: string, permission: string, data: Joi.Schema | undefined, extra: Partial<RouteDocs> = {}): RouteDocs => ({
  tag: VENDOR_LEADS_TAG,
  summary,
  auth: AUTH_VENDOR,
  permission,
  rateLimit: '120 reads / 60 writes per user per minute',
  headers: VENDOR_HEADER,
  success: { status: 200, description: 'OK', ...(data === undefined ? {} : { data }) },
  errors: [403, 404, 409, 422],
  ...extra,
});

export const BOOKING_DOCS = {
  // ── customer ──
  slots: {
    tag: CALLS_TAG,
    summary: 'Open slots of one day',
    description: 'Pooled grid for the product, farm, call type and language: each slot shows how many reps are free. Same eligibility as the hold.',
    auth: AUTH_CUSTOMER,
    success: { status: 200, description: 'Slots', data: Joi.object({ date: Joi.string(), slots: Joi.array().items(Joi.object({ startAt: iso, endAt: iso, free: Joi.number().integer() })) }) },
    errors: [404, 409, 422, 503],
  },
  hold: {
    tag: CALLS_TAG,
    summary: 'Hold a slot',
    description: 'Holds the slot for a few minutes with the best free rep (brand rep → category → production type, round-robin). One hold per farmer; a new hold releases the old one. Taken meanwhile → 409 SLOT_UNAVAILABLE with up to 3 alternatives.',
    auth: AUTH_CUSTOMER,
    rateLimit: '20 per user per minute',
    success: { status: 201, description: 'Held', data: holdSchema },
    errors: [404, 409, 422, 503],
  },
  release: { tag: CALLS_TAG, summary: 'Release my hold', auth: AUTH_CUSTOMER, success: { status: 200, description: 'Released', data: Joi.object({ released: Joi.boolean() }) }, errors: [404] },
  confirm: {
    tag: CALLS_TAG,
    summary: 'Confirm the booking',
    description: 'Turns the hold into a booking with the enquiry and the three consents (routing, share with brand, recording). Scores the lead, starts the 2-working-hour acknowledgement clock and tells the assigned rep. Confirming twice returns the same booking.',
    auth: AUTH_CUSTOMER,
    success: { status: 201, description: 'Booked', data: bookingSchema },
    errors: [404, 409, 422, 503],
  },
  mine: { tag: CALLS_TAG, summary: 'My bookings', auth: AUTH_CUSTOMER, success: { status: 200, description: 'Newest first', data: Joi.array().items(bookingSchema), paginated: true } },
  one: { tag: CALLS_TAG, summary: 'One of my bookings', auth: AUTH_CUSTOMER, success: { status: 200, description: 'Booking + journey', data: bookingSchema }, errors: [404] },

  // ── vendor reps ──
  week: { ...vendorDoc('Rep week grid', 'vendor_leads.view', repWeekSchema), tag: VENDOR_REPS_TAG, description: '30-minute cells inside each rep\'s weekly windows: BOOKED, VISIT, BLOCKED (leave, break, holiday) or OPEN.' },
  setAvailability: {
    ...vendorDoc('Set a rep\'s availability', 'vendor_leads.manage', undefined),
    tag: VENDOR_REPS_TAG,
    description: 'Replaces the weekly windows (HH:mm on a 30-minute step), call types, covered pin codes, daily cap and back-up rep. Breaks set by FarmX stay. Audited.',
  },
  leave: {
    ...vendorDoc('Put a rep on leave', 'vendor_leads.manage', Joi.object({ repId: Joi.string().guid(), from: Joi.string(), to: Joi.string(), timeOffId: Joi.string().guid(), rerouted: Joi.number().integer(), needsAttention: Joi.number().integer(), backupRep: Joi.string().allow(null) })),
    tag: VENDOR_REPS_TAG,
    description: 'Blocks the dates (≤ 90 days) and moves the rep\'s open leads in that window to the mapped back-up rep where they are free (cap, call type, language, territory). A lead nobody can take is flagged for FarmX, never left without a rep. Audited.',
  },

  // ── vendor leads ──
  leads: { ...vendorDoc('Lead queue', 'vendor_leads.view', Joi.array().items(leadRowSchema)), description: 'Score (high first), then slot. Filters: queue status, rep, product, territory, lead number / product text.', success: { status: 200, description: 'Leads', data: Joi.array().items(leadRowSchema), paginated: true } },
  lead: vendorDoc('Lead card', 'vendor_leads.view', leadDetailSchema, { description: 'Farm size band (never the farmer\'s name or number), product with the pack\'s published tier prices, enquiry, score breakdown, consent, timeline and escalation.' }),
  acknowledge: vendorDoc('Acknowledge a lead', 'vendor_leads.view', Joi.object({ leadId: Joi.string().guid(), status: Joi.string(), acknowledgedAt: iso.allow(null) }), { description: 'Stops the 2-working-hour clock. Assigned rep or a lead manager. Repeating it is a no-op.' }),
  assign: vendorDoc('Assign a lead to a rep', 'vendor_leads.manage', Joi.object({ leadId: Joi.string().guid(), repId: Joi.string().guid(), rep: Joi.string(), status: Joi.string() }), { description: 'Only before the call starts. Checks the rep\'s call types, language, daily cap, leave and the slot. Audited; the new rep is told.' }),
  startCall: vendorDoc('Start a call (manual)', 'vendor_leads.view', callSchema.keys({ phone: Joi.string(), farmerName: Joi.string().allow(null) }), {
    description: 'No call bridge yet: shows the farmer\'s number to the **assigned rep only**, after acknowledgement and only when the farmer agreed to share it with your company. Every reveal is audited.',
  }),
  whatsapp: { ...vendorDoc('Open WhatsApp (field app)', 'vendor_leads.view', Joi.object({ link: Joi.string().example('https://wa.me/919800000000?text=…') })), tag: FIELD_TAG, description: 'A `wa.me` link for the assigned rep (same rules as the call). Logged and audited.' },
  disposition: vendorDoc('Log the disposition', 'vendor_leads.view', Joi.object({ leadId: Joi.string().guid(), status: Joi.string(), disposition: Joi.string().allow(null) }), {
    description: 'One of seven, after a call was started. NOT_REACHABLE keeps the lead open until the attempts run out; the others close the call.',
  }),
  buildAssisted: vendorDoc('Build an assisted order', 'vendor_leads.view', assistedSchema, {
    description: 'Quantity → the farmer\'s own published price (tiers, membership, offers) for your pack. Prescription medicines are flagged and cannot be confirmed here. Rebuilding replaces the open draft.',
  }),
  sendOtp: vendorDoc('Send the farmer the order code', 'vendor_leads.view', assistedSchema.keys({ sentTo: Joi.string(), resendInSeconds: Joi.number().integer().allow(null) }), {
    description: 'SMS to the farmer\'s own mobile with rep, product, quantity and amount. ≤ 5 sends per order.',
    headers: { ...VENDOR_HEADER, ...IDEMPOTENT },
  }),
  confirmAssisted: vendorDoc('Confirm with the farmer\'s code', 'vendor_leads.view', assistedSchema.keys({ paymentDueAt: iso.allow(null), message: Joi.string() }), {
    description: 'The farmer\'s code places a prepaid order in their name (they pay with the UPI link FarmX sends). The lead turns Converted. A retry after a failure places the same order.',
    headers: { ...VENDOR_HEADER, ...IDEMPOTENT },
  }),
  funnel: vendorDoc('Lead funnel (one month)', 'vendor_leads.view', funnelSchema, { description: 'Stages, per-rep SLA, disposition mix, call types. Leads with an accepted dispute are left out.' }),
  exportDay: vendorDoc('Day list as CSV / PDF', 'vendor_leads.view', undefined, { description: 'Leads with a slot on that IST day (≤ 1,000). Returns the file.', success: { status: 200, description: 'text/csv or application/pdf' } }),
  digestState: vendorDoc('My daily digest setting', 'vendor_leads.view', Joi.object({ enabled: Joi.boolean() })),
  setDigest: vendorDoc('Daily digest on / off', 'vendor_leads.view', Joi.object({ enabled: Joi.boolean(), updatedAt: iso }), { description: '08:00 IST summary of open and late leads, for you at this vendor.' }),
  dispute: vendorDoc('Raise a dispute', 'vendor_leads.manage', disputeSchema, { description: 'To the FarmX Sales Lead Desk, with a reason code (`/v1/vendor/master/reason-codes?type=LEAD_DISPUTE`). One open dispute per lead.', success: { status: 201, description: 'Raised', data: disputeSchema } }),
  disputes: { ...vendorDoc('My disputes', 'vendor_leads.view', Joi.array().items(disputeSchema)), success: { status: 200, description: 'Newest first', data: Joi.array().items(disputeSchema), paginated: true } },

  // ── field app ──
  sync: { ...vendorDoc('Offline sync', 'vendor_leads.field', Joi.object({ serverTime: iso, onDuty: Joi.boolean(), leads: Joi.array().items(leadRowSchema), slots: Joi.array().items(Joi.object()), tiers: Joi.array().items(Joi.object()) })), tag: FIELD_TAG, auth: AUTH_FIELD },
  onDuty: { ...vendorDoc('Available / unavailable', 'vendor_leads.field', Joi.object({ available: Joi.boolean() })), tag: FIELD_TAG, auth: AUTH_FIELD, description: 'Off = no new bookings for you; booked calls stay. Audited.' },
  slots2: { ...vendorDoc('My booked calls', 'vendor_leads.field', Joi.array().items(leadRowSchema)), tag: FIELD_TAG, auth: AUTH_FIELD, description: 'Between two IST days (default the next 7, ≤ 31).' },
  visits: { ...vendorDoc('My farm visits', 'vendor_leads.field', Joi.array().items(leadRowSchema)), tag: FIELD_TAG, auth: AUTH_FIELD },
  orders: { ...vendorDoc('Assisted orders I placed', 'vendor_leads.field', Joi.array().items(assistedSchema)), tag: FIELD_TAG, auth: AUTH_FIELD, success: { status: 200, description: 'Newest first', data: Joi.array().items(assistedSchema), paginated: true } },

  // ── FarmX desk ──
  deskLeads: { tag: ADMIN_LEAD_DESK_TAG, summary: 'All leads (desk)', auth: AUTH_ADMIN, permission: 'leads.view', success: { status: 200, description: 'Newest first', data: Joi.array().items(leadRowSchema.keys({ vendorId: Joi.string().guid().allow(null), createdAt: iso })), paginated: true } },
  deskLead: { tag: ADMIN_LEAD_DESK_TAG, summary: 'One lead (desk)', auth: AUTH_ADMIN, permission: 'leads.view', success: { status: 200, description: 'Lead', data: leadDetailSchema.keys({ vendorId: Joi.string().guid().allow(null), outcomeNote: Joi.string().allow(null) }) }, errors: [404] },
  deskReassign: { tag: ADMIN_LEAD_DESK_TAG, summary: 'Reassign a lead (desk)', description: 'To any rep (FarmX specialist or a vendor rep); the lead follows that rep\'s vendor. Reason + audit.', auth: AUTH_ADMIN, permission: 'leads.manage', success: { status: 200, description: 'Moved', data: Joi.object() }, errors: [404, 409, 422] },
  deskDisputes: { tag: ADMIN_LEAD_DESK_TAG, summary: 'Lead disputes', auth: AUTH_ADMIN, permission: 'leads.view', success: { status: 200, description: 'Newest first', data: Joi.array().items(disputeSchema.keys({ vendorId: Joi.string().guid(), raisedByUserId: Joi.string().guid(), reviewerUserId: Joi.string().guid().allow(null), version: Joi.number().integer() })), paginated: true } },
  reviewDispute: { tag: ADMIN_LEAD_DESK_TAG, summary: 'Take a dispute for review', auth: AUTH_ADMIN, permission: 'leads.manage', success: { status: 200, description: 'UNDER_REVIEW', data: disputeSchema }, errors: [404, 409] },
  decideDispute: { tag: ADMIN_LEAD_DESK_TAG, summary: 'Decide a dispute', description: 'Manual decision with a reason. ACCEPTED closes the lead and leaves it out of the vendor\'s SLA and funnel. The vendor\'s lead managers are told. Audited.', auth: AUTH_ADMIN, permission: 'leads.manage', success: { status: 200, description: 'Decided', data: disputeSchema }, errors: [404, 409, 422] },
  slaBoard: {
    tag: ADMIN_LEAD_DESK_TAG,
    summary: 'SLA board',
    description: 'Per vendor, last 30 days: open, due within 30 minutes, breached, acknowledged and the in-SLA rate. Worst first (≤ 50).',
    auth: AUTH_ADMIN,
    permission: 'leads.view',
    success: { status: 200, description: 'Rows', data: Joi.array().items(Joi.object({ vendorId: Joi.string().guid().allow(null), vendor: Joi.string().allow(null), open: Joi.number().integer(), dueSoon: Joi.number().integer(), breached: Joi.number().integer(), acknowledged: Joi.number().integer(), slaRate: Joi.number() })) },
  },
} satisfies Record<string, RouteDocs>;
