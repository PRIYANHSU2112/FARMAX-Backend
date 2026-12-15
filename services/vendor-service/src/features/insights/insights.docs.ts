import Joi from 'joi';

import { AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const REPORTS = 'vendor_portal.reports';
const money = Joi.string().example('12450.00');
const nul = (s: Joi.Schema) => s.allow(null);

const hit = Joi.object({
  kind: Joi.string().valid('SKU', 'BATCH', 'CONSIGNMENT', 'PO', 'CAMPAIGN', 'LEAD'),
  id: Joi.string(),
  title: Joi.string(),
  subtitle: nul(Joi.string()),
  consignmentId: nul(Joi.string()).description('BATCH: the consignment it came in on'),
});
const sku = Joi.object({
  sku: Joi.string().description('Variant id'),
  item: Joi.string(),
  pack: Joi.string(),
  monthsOfHistory: Joi.number(),
  weeksOfHistory: Joi.number(),
  confidence: Joi.string().valid('HIGH', 'MEDIUM', 'LOW').description('HIGH ≥ 104 weeks of sales, MEDIUM ≥ 52, LOW under 52'),
  unitsLast52Weeks: Joi.number(),
});
const point = Joi.object({ period: Joi.string().description('Monday of the IST week'), actual: nul(Joi.number()), forecast: nul(Joi.number()), low: nul(Joi.number()), high: nul(Joi.number()) });
const forecast = Joi.object({
  sku: Joi.string(),
  status: Joi.string().valid('OK', 'INSUFFICIENT_DATA'),
  weeksAvailable: Joi.number(),
  weeksNeeded: Joi.number().example(52),
  basis: Joi.string(),
  accuracyPct: nul(Joi.number()),
  weeksOfCover: nul(Joi.number()),
  points: Joi.array().items(point),
});
const suggestion = Joi.object({
  suggestionId: Joi.string(),
  nodeId: Joi.string(),
  node: Joi.string(),
  sku: Joi.string(),
  item: Joi.string(),
  suggestedQty: Joi.number(),
  forecastQty: Joi.number(),
  stockQty: Joi.number(),
  reason: Joi.string(),
  status: Joi.string().valid('OPEN', 'ACCEPTED', 'REJECTED', 'EXPIRED'),
  quotationId: nul(Joi.string()),
  createdAt: Joi.date(),
});
const report = Joi.object({ reportKey: Joi.string(), name: Joi.string(), description: Joi.string(), frequency: Joi.string(), lastRunAt: nul(Joi.date()), formats: Joi.array().items(Joi.string()), period: Joi.string().valid('MONTH', 'RANGE', 'NONE') });
const job = Joi.object({
  jobId: Joi.string(),
  reportKey: Joi.string(),
  format: Joi.string(),
  status: Joi.string().valid('QUEUED', 'RUNNING', 'READY', 'FAILED'),
  downloadUrl: nul(Joi.string()).description('Authenticated API path that streams the file (never a storage URL)'),
  expiresAt: nul(Joi.date()),
  error: nul(Joi.string()),
  rowCount: nul(Joi.number()),
  params: Joi.object(),
  createdAt: Joi.date(),
});
const schedule = Joi.object({
  scheduleId: Joi.string(),
  reportKey: Joi.string(),
  reportName: Joi.string(),
  frequency: Joi.string(),
  format: Joi.string(),
  recipients: Joi.array().items(Joi.string()),
  bounced: Joi.array().items(Joi.string()),
  nextRunAt: Joi.date(),
  lastRunAt: nul(Joi.date()),
  version: Joi.number(),
});
const section = (s: Joi.Schema) => nul(s).description('null when not permitted or not available (see `unavailable`)');

export const INSIGHTS_DOCS = {
  search: vdoc('Global search (#15)', 'Own SKUs, batches, consignments, POs, campaigns and leads: prefix lookups, at most 5 per owner, each owner asked with an 800 ms budget. Another vendor’s records never match (neutral empty list).', 'vendor_portal.view', Joi.array().items(hit), { errors: [403, 422] }),
  dashboard: vdoc(
    'Vendor home (#36)',
    'One read for the ERP home. Sections load in parallel (800 ms each) and are cached 60 s per vendor; a section the user may not see or that did not answer is null and named in `unavailable` (NOT_PERMITTED / NOT_AVAILABLE). `from`/`to` pick the off-take months (default the last 12, at most 24).',
    'vendor_portal.view',
    Joi.object({
      asOf: Joi.date(),
      position: section(Joi.array().items(Joi.object({ state: Joi.string(), value: money, units: Joi.number() }))),
      settlement: section(Joi.object({ settledToday: money, inTodaysRun: money, deductions: money, nextPayout: nul(Joi.object({ at: Joi.date(), amount: money, account: nul(Joi.string()) })), runClosesAt: Joi.date() })).description('vendor_finance.view'),
      ads: section(Joi.object({ walletBalance: money, liveBookings: Joi.number(), nextPremium: Joi.array() })).description('vendor_ads.view; nextPremium is empty (Future)'),
      flagged: section(Joi.array().items(Joi.object({ batchId: Joi.string(), sku: Joi.string(), batch: Joi.string(), daysToExpiry: Joi.number(), tool: Joi.string() }))),
      leads: section(Joi.array().items(Joi.object({ leadId: Joi.string(), farm: Joi.string(), score: Joi.string(), territory: Joi.string(), slaDueAt: Joi.date() }))).description('vendor_leads.view (not field-only users)'),
      licences: section(Joi.array().items(Joi.object({ licenceId: Joi.string(), name: Joi.string(), expiresOn: Joi.string(), daysLeft: Joi.number() }))),
      stockByNode: section(Joi.array().items(Joi.object({ nodeId: Joi.string(), node: Joi.string(), units: Joi.number(), value: money, fillPercent: nul(Joi.number()), cold: nul(Joi.boolean()) }))),
      expiry: section(Joi.array().items(Joi.object({ tier: Joi.string().valid('safe', 'tier1', 'tier2', 'tier3'), value: money }))),
      projectedWriteOff: nul(money),
      offtake: section(Joi.array().items(Joi.object({ month: Joi.string(), thisYear: Joi.number(), lastYear: Joi.number() }))),
      counts: Joi.object({ catalogueChecks: Joi.number(), flaggedBatches: Joi.number(), openLeads: Joi.number() }),
      unavailable: Joi.object().pattern(Joi.string(), Joi.string().valid('NOT_PERMITTED', 'NOT_AVAILABLE')),
    }),
    { errors: [403] },
  ),
  skus: vdoc('Demand SKUs (#91)', 'Packs you supply or sold on FarmX, most sold in the last 52 weeks first, with weeks of sales history and forecast confidence. `q` = name / pack text.', REPORTS, sku, { paginated: true }),
  forecast: vdoc(
    'Forecast (#92)',
    'Your weekly sales (returns netted) of the last 26 weeks and a seasonal-naive forecast of the next 12 (same week last year) with an 80 % band and accuracy (last 13 weeks); weeks of cover = sellable units ÷ expected weekly units. Under 52 weeks of history: `INSUFFICIENT_DATA` with actuals only.',
    REPORTS,
    forecast,
  ),
  territory: vdoc('Territory off-take (#93)', 'Your units by delivery district × month (last 12 months). A cell with fewer than 25 buying farms is null, so no farm can be singled out; districts are in name order.', REPORTS, Joi.object({ months: Joi.array().items(Joi.string()), minFarms: Joi.number(), rows: Joi.array().items(Joi.object({ territory: Joi.string(), values: Joi.array().items(nul(Joi.number())) })) })),
  seasonal: vdoc('Seasonal index (#94)', 'Average units per calendar month ÷ the average month × 100, from complete months. Under 12 months of sales: `INSUFFICIENT_DATA`.', REPORTS, Joi.object({ status: Joi.string().valid('OK', 'INSUFFICIENT_DATA'), monthsAvailable: Joi.number(), months: Joi.array().items(Joi.object({ month: Joi.string(), index: Joi.number() })) })),
  suggestions: vdoc('Replenishment suggestions (#95)', 'Made nightly per node: next 4 weeks (same weeks last year) minus sellable stock there. OPEN by default; older open ones expire at the next run.', REPORTS, suggestion, { paginated: true }),
  accept: vdoc('Accept a suggestion (#96)', 'Creates a DRAFT quotation (source FORECAST) for that node with the suggested quantity at today’s agreed rate; you review and submit it. Needs `vendor_portal.procurement` too. 409 NO_RATE / ALREADY_DECIDED.', REPORTS, Joi.object({ suggestionId: Joi.string(), status: Joi.string(), quotationId: Joi.string() }), { write: true, errors: [403, 404, 409] }),
  reject: vdoc('Reject a suggestion (#97)', 'With a reason (audited). 409 ALREADY_DECIDED.', REPORTS, Joi.object({ suggestionId: Joi.string(), status: Joi.string() }), { write: true }),
  reports: vdoc('Report catalogue (#101)', 'Reports you may run (finance reports need `vendor_finance.view`, quotations `vendor_portal.procurement`), with schedule frequency and last run.', REPORTS, Joi.array().items(report), { errors: [403] }),
  export: vdoc(
    'Export a report (#102)',
    'Queues a background export (XLSX / PDF, ≤ 10,000 rows). MONTH reports take `month` (default last month); RANGE reports take `from`/`to` IST days, inclusive (default last 30 days, ≤ 366). At most 5 running per vendor (409 TOO_MANY_EXPORTS).',
    REPORTS,
    job,
    { status: 201, write: true, errors: [403, 404, 409, 422] },
  ),
  job: vdoc('Export status (#103)', 'QUEUED → RUNNING → READY (file kept 24 hours) or FAILED. `downloadUrl` is the authenticated download route below.', REPORTS, job),
  download: vdoc('Download an export', 'Streams the file (XLSX / PDF) after checking vendor and report permission. 409 EXPORT_NOT_READY / EXPORT_EXPIRED.', REPORTS, undefined, { errors: [403, 404, 409] }),
  schedules: vdoc('Scheduled reports (#104)', 'Schedules of reports you may run; `bounced` stays empty until email bounces are reported.', REPORTS, Joi.array().items(schedule), { errors: [403] }),
  createSchedule: vdoc('Schedule a report (#105)', 'DAILY / WEEKLY (Monday) / MONTHLY (1st) at 07:00 IST. Recipients (≤ 10) must be your portal users or at your company email domain (free-mail domains never count); portal users get an in-app + email note to download. At most 20 per vendor.', REPORTS, schedule, { status: 201, write: true }),
  updateSchedule: vdoc('Update a schedule (#106)', 'Any of report, frequency, format, recipients; `expectedVersion` guards concurrent edits (409 STALE_VERSION).', REPORTS, schedule, { write: true }),
  deleteSchedule: vdoc('Delete a schedule (#107)', 'Audited.', REPORTS, Joi.object({ scheduleId: Joi.string(), deleted: Joi.boolean() })),
};
