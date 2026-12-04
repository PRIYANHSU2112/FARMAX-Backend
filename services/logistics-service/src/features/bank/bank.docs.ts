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
      "Bank account (IFSC + number typed twice) or UPI id, in the account holder's name. **Manual payouts (default):** a passbook / cheque photo is required (`bank_proof` upload; 422 `PASSBOOK_REQUIRED`); the number is stored encrypted for the warehouse that pays, the app only ever shows the last 4 digits; finance checks the photo and approves (status VALIDATING until then). **RazorpayX payouts:** the number goes once to RazorpayX (penny drop + name match) and only the last 4 digits are kept. Either way a change waits 48 h and needs finance approval (payouts are held meanwhile; push notice). The photo is deleted once the account is decided. One change at a time (409 `BANK_CHANGE_IN_PROGRESS`); unknown IFSC → 422 `IFSC_NOT_FOUND`.",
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
    description: `Newest first; \`status=VALIDATING\` = waiting for the passbook check (manual payouts), \`AWAITING_APPROVAL\` = RazorpayX-checked changes. ${KEY}.`,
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
    description: `While the account is undecided: \`passbookUrl\` (signed link to the photo) and the full \`accountNumber\` / \`vpa\` to compare with it; that read is audited. ${KEY}.`,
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
    summary: 'Approve a bank account',
    description: `After checking the passbook (manual payouts, VALIDATING) or the RazorpayX check (AWAITING_APPROVAL). A change only after the 48 h cooling period (409 \`COOLING_PERIOD\`): the new account becomes ACTIVE, the old one REPLACED; held payouts continue. Audited. ${KEY}.`,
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
