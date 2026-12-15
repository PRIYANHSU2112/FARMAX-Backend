import Joi from 'joi';

import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';

import { COLUMNS } from './product-info.rules.js';

const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const KEYS = COLUMNS.map((c) => c.key);

const issue = Joi.object({ field: Joi.string(), message: Joi.string() });
const row = Joi.object({
  rowId: Joi.string(),
  rowNo: Joi.number().integer().description('Row number in the file (header = 1)'),
  product: Joi.string(),
  state: Joi.string().valid('GOOD', 'WAITING', 'APPROVED', 'REJECTED'),
  values: Joi.object().pattern(Joi.string().valid(...KEYS), Joi.string()),
  errors: Joi.array().items(issue),
  decisionNote: Joi.string().allow(null),
  decidedAt: Joi.date().allow(null),
  version: Joi.number().integer(),
});
const upload = Joi.object({
  uploadId: Joi.string(),
  fileName: Joi.string(),
  format: Joi.string().valid('CSV', 'XLSX'),
  uploadedAt: Joi.date(),
  uploadedBy: Joi.string().description('Portal user name'),
  status: Joi.string().valid('VALIDATING', 'DONE', 'FAILED'),
  failReason: Joi.string().allow(null),
  ignoredColumns: Joi.array().items(Joi.string()).description('Price, unknown and repeated columns that were not read'),
  rowsTotal: Joi.number().integer(),
  rowsGood: Joi.number().integer().description('Good + approved rows'),
  rowsWaiting: Joi.number().integer(),
  rowsApproved: Joi.number().integer(),
  rowsRejected: Joi.number().integer(),
  version: Joi.number().integer(),
});
const staffUpload = Joi.object({
  id: Joi.string(),
  vendorId: Joi.string(),
  fileName: Joi.string(),
  format: Joi.string(),
  sha256: Joi.string(),
  size: Joi.number().integer(),
  status: Joi.string().valid('VALIDATING', 'DONE', 'FAILED'),
  failReason: Joi.string().allow(null),
  ignoredColumns: Joi.array().items(Joi.string()),
  rowsTotal: Joi.number().integer(),
  rowsGood: Joi.number().integer(),
  rowsWaiting: Joi.number().integer(),
  rowsApproved: Joi.number().integer(),
  rowsRejected: Joi.number().integer(),
  uploadedBy: Joi.string(),
  parsedAt: Joi.date().allow(null),
  createdAt: Joi.date(),
  version: Joi.number().integer(),
});
const staffRow = row.keys({ id: Joi.string(), uploadId: Joi.string(), decidedBy: Joi.string().allow(null), variantId: Joi.string().allow(null) });
const FILE = { 'Content-Type': { description: 'text/csv (template) or application/pdf (listing guide)' } };

export const PRODUCT_INFO_DOCS = {
  template: vdoc(
    'Product template and Listing Guide (#42)',
    '`file=template` → CSV with the column names and one example row (opens in Excel; price columns are not part of it). `file=listing-guide` → PDF: each column, required or not, rule and example.',
    'vendor_portal.view',
    undefined,
    { errors: [403], headers: FILE },
  ),
  upload: vdoc(
    'Upload a product file (#43)',
    'JSON `{ fileName, content }` with the file as base64 (.csv or .xlsx, at most 2 MB, 2000 rows). Answers VALIDATING at once; a job checks every row within seconds (poll #45). Price columns are ignored.',
    'vendor_portal.manage',
    upload,
    { status: 201, write: true, errors: [403, 422] },
  ),
  list: vdoc('Upload history (#44)', 'Newest first.', 'vendor_portal.view', upload, { paginated: true, errors: [403] }),
  get: vdoc('Rows of an upload (#45)', 'Every row with its field errors: GOOD rows go to FarmX for review, WAITING rows wait for a fix, APPROVED / REJECTED are FarmX decisions.', 'vendor_portal.view', upload.keys({ rows: Joi.array().items(row) }), {
    errors: [403, 404],
  }),
  fix: vdoc('Fix a row (#46)', 'New values for some columns of a GOOD / WAITING row; it is validated again. 409 ROW_DECIDED once FarmX decided it.', 'vendor_portal.manage', row, { write: true, errors: [403, 404] }),
  adminList: staff('Vendor product-information uploads', 'Filter vendor, status, or `pending=true` (good rows not decided yet: the review queue).', 'vendors.catalogue_review', staffUpload, { paginated: true }),
  adminGet: staff('One product-information upload', 'With every row and its decision.', 'vendors.catalogue_review', staffUpload.keys({ rows: Joi.array().items(staffRow) }), { errors: [404] }),
  approveGood: staff('Approve all good rows', 'Every GOOD row of the upload → APPROVED (one notice to the vendor). The catalogue team then builds the listings by hand. 409 NOTHING_TO_APPROVE.', 'vendors.catalogue_review', staffUpload.keys({ approved: Joi.number().integer() }), {
    write: true,
  }),
  approveRow: staff('Approve a row', 'GOOD → APPROVED; optionally the variant it was built as or matched to.', 'vendors.catalogue_review', staffRow, { write: true }),
  rejectRow: staff('Reject a row', 'GOOD / WAITING → REJECTED with the reason the vendor reads.', 'vendors.catalogue_review', staffRow, { write: true }),
};

