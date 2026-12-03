import type { RouteDocs } from '@farmx/common/server';

import {
  AUTH_DRIVER,
  AUTH_GLOBAL,
  DRIVER_TAG,
  IDEMPOTENCY_HEADER,
  IDS,
  tagOf,
} from '../../docs/shared.js';

export const BANK_AREA = 'Bank details';
const KEY = '`logistics.bank_change_approve` (GLOBAL)';

const account = {
  bankAccountId: IDS.document,
  status: 'ACTIVE',
  isChange: false,
  accountType: 'BANK_ACCOUNT',
  accountName: 'Sanaka Ramesh',
  bankName: 'State Bank of India',
  branch: 'Tanuku',
  ifsc: 'SBIN0001234',
  last4: '9012',
  vpaMasked: null,
  failureReason: null,
  verifiedAt: '2026-12-03T10:00:00.000Z',
  coolingUntil: null,
  rejectReason: null,
  passbookOnFile: false,
  createdAt: '2026-12-03T09:58:00.000Z',
};

export const bankDocs: Record<
  'mine' | 'ifsc' | 'submit' | 'list' | 'detail' | 'approve' | 'reject',
  RouteDocs
> = {
  mine: {
    tag: DRIVER_TAG(BANK_AREA),
    summary: 'My bank details',
    description:
      'The ACTIVE payout account (last 4 digits only), the latest change (VALIDATING → AWAITING_APPROVAL with `coolingUntil` → ACTIVE; or FAILED / REJECTED with the reason) and why payouts wait (`BANK_NOT_VERIFIED`, `BANK_CHANGE_PENDING`).',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Bank details',
      example: { success: true, data: { account, change: null, payoutsHeld: null } },
    },
    errors: [403],
  },
  ifsc: {
    tag: DRIVER_TAG(BANK_AREA),
    summary: 'Look up an IFSC',
    description: 'Bank and branch names for the form (404 when unknown).',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Branch',
      example: {
        success: true,
        data: {
          ifsc: 'SBIN0001234',
          bank: 'State Bank of India',
          branch: 'Tanuku',
          city: 'Tanuku',
        },
      },
    },
    errors: [404, 503],
  },
  submit: {
    tag: DRIVER_TAG(BANK_AREA),
    summary: 'Add or change my bank account',
    description:
      "Bank account (IFSC + number typed twice) or UPI id, in the account holder's name. The number goes once to RazorpayX through payment-service (penny drop + name match) and is never stored: only the last 4 digits. The first account becomes ACTIVE when verified; a change waits 48 h and needs finance approval (payouts are held meanwhile; SMS / push notices). Optional passbook photo (`bank_proof` upload): deleted once the account is decided, at most 7 days later. One change at a time (409 `BANK_CHANGE_IN_PROGRESS`); unknown IFSC → 422 `IFSC_NOT_FOUND`.",
    auth: AUTH_DRIVER,
    rateLimit: '60 writes per user per minute',
    headers: IDEMPOTENCY_HEADER,
    requestExample: {
      accountType: 'BANK_ACCOUNT',
      accountName: 'Sanaka Ramesh',
      ifsc: 'SBIN0001234',
      accountNumber: '123456789012',
      confirmAccountNumber: '123456789012',
      passbookReceipt: 'eyJ…',
    },
    success: {
      status: 200,
      description: 'Submitted (same shape as GET)',
      example: { success: true, data: { account, change: null, payoutsHeld: null } },
    },
    errors: [409, 422, 503],
  },
  list: {
    tag: tagOf('admin', BANK_AREA),
    summary: 'Driver bank accounts',
    description: `Newest first; \`status=AWAITING_APPROVAL\` = the change queue. ${KEY}.`,
    auth: AUTH_GLOBAL,
    rateLimit: 'none',
    success: {
      status: 200,
      description: 'Page',
      example: { success: true, data: [{ ...account, driverId: IDS.driver }] },
    },
    errors: [403],
  },
  detail: {
    tag: tagOf('admin', BANK_AREA),
    summary: 'Bank account detail',
    description: KEY,
    auth: AUTH_GLOBAL,
    rateLimit: 'none',
    success: {
      status: 200,
      description: 'Account',
      example: { success: true, data: { ...account, driverId: IDS.driver } },
    },
    errors: [403, 404],
  },
  approve: {
    tag: tagOf('admin', BANK_AREA),
    summary: 'Approve a bank account change',
    description: `Only after the cooling period (409 \`COOLING_PERIOD\`): the new account becomes ACTIVE, the old one REPLACED; held payouts continue. Audited. ${KEY}.`,
    auth: AUTH_GLOBAL,
    rateLimit: '60 writes per user per minute',
    success: {
      status: 200,
      description: 'Approved',
      example: { success: true, data: { ...account, driverId: IDS.driver } },
    },
    errors: [403, 404, 409],
  },
  reject: {
    tag: tagOf('admin', BANK_AREA),
    summary: 'Reject a bank account change',
    description: `With a reason (audited); the current account stays. ${KEY}.`,
    auth: AUTH_GLOBAL,
    rateLimit: '60 writes per user per minute',
    requestExample: { reason: 'Driver did not confirm the change on the call' },
    success: {
      status: 200,
      description: 'Rejected',
      example: { success: true, data: { ...account, status: 'REJECTED', driverId: IDS.driver } },
    },
    errors: [403, 404, 409],
  },
};
