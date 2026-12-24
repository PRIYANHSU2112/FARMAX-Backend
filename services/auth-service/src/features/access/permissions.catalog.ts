/**
 * FIXED permission catalog — the single source of truth for every permission key.
 *
 * Permissions are code, not data: adding/removing a key is a code change + `pnpm db:seed`,
 * which upserts every entry and marks keys no longer listed here as deprecated.
 * No runtime API creates, renames or deletes a permission. Roles are dynamic and are built
 * from these keys in the admin panel.
 *
 * Source: FarmX Admin Panel Role-wise Permissions §3 (module matrix) and §5 (key pattern),
 * PRD §16.2 (access matrix) and §17 (approval matrix).
 *
 * Rules:
 *  - key = `<module>.<action>`, lower snake_case.
 *  - sensitive: requires a reason, an audit entry and step-up MFA when exercised.
 *  - assignable=false: reserved for the seeded `super_admin` system role (PRD P8 "sole authority").
 *  - scopes: scopes the permission may be granted with. GLOBAL is always implied for super_admin.
 */

import { CHARTERED_ACCOUNTANT_ROLE, MANAGING_DIRECTOR_ROLE } from '@farmx/common/auth';

export type PermissionScope = 'GLOBAL' | 'WAREHOUSE' | 'REGION' | 'VENDOR' | 'OWN';

export interface PermissionDefinition {
  readonly key: string;
  readonly description: string;
  readonly sensitive?: boolean;
  readonly assignable?: boolean;
  readonly scopes?: readonly PermissionScope[];
}

export interface PermissionModule {
  readonly module: string;
  readonly label: string;
  readonly permissions: readonly PermissionDefinition[];
}

const G: readonly PermissionScope[] = ['GLOBAL'];
const GR: readonly PermissionScope[] = ['GLOBAL', 'REGION'];
const GW: readonly PermissionScope[] = ['GLOBAL', 'REGION', 'WAREHOUSE'];
const GV: readonly PermissionScope[] = ['GLOBAL', 'REGION', 'VENDOR'];
const GWO: readonly PermissionScope[] = ['GLOBAL', 'REGION', 'WAREHOUSE', 'OWN'];
const GRO: readonly PermissionScope[] = ['GLOBAL', 'REGION', 'OWN'];
const ALL: readonly PermissionScope[] = ['GLOBAL', 'REGION', 'WAREHOUSE', 'VENDOR', 'OWN'];
const V: readonly PermissionScope[] = ['VENDOR'];

export const PERMISSION_CATALOG: readonly PermissionModule[] = [
  {
    module: 'dashboard',
    label: 'Dashboard & analytics',
    permissions: [
      { key: 'dashboard.view', description: 'View dashboards and KPI cards', scopes: ALL },
    ],
  },
  {
    module: 'users',
    label: 'Users',
    permissions: [
      { key: 'users.view', description: 'View admin/staff users', scopes: GR },
      {
        key: 'users.invite',
        description: 'Invite or create staff users',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'users.update',
        description: 'Edit staff user profile and identifiers',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'users.suspend',
        description: 'Suspend, reactivate or deactivate a user',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'users.reset_mfa',
        description: 'Reset a user’s MFA enrolment',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'users.devices_view',
        description: 'View a user’s devices and login history',
        scopes: GR,
      },
      {
        key: 'users.devices_block',
        description: 'Block, unblock or revoke a user’s device',
        sensitive: true,
        scopes: G,
      },
      { key: 'users.sessions_view', description: 'View a user’s active sessions', scopes: GR },
      {
        key: 'users.sessions_revoke',
        description: 'Force sign-out of a user’s sessions',
        sensitive: true,
        scopes: G,
      },
      { key: 'users.export', description: 'Export user lists', sensitive: true, scopes: G },
    ],
  },
  {
    module: 'roles',
    label: 'Roles & permissions',
    permissions: [
      { key: 'roles.view', description: 'View roles and their permissions', scopes: G },
      {
        key: 'roles.create',
        description: 'Create a dynamic role',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'roles.update',
        description: 'Edit a role and its permission set',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'roles.archive',
        description: 'Archive a role',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'roles.assign',
        description: 'Assign or revoke roles for users',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      { key: 'permissions.view', description: 'View the fixed permission catalog', scopes: G },
    ],
  },
  {
    module: 'audit_logs',
    label: 'Audit logs',
    permissions: [
      { key: 'audit_logs.view', description: 'View audit and authentication logs', scopes: GR },
      { key: 'audit_logs.export', description: 'Export audit logs', sensitive: true, scopes: G },
    ],
  },
  {
    module: 'customers',
    label: 'Customer & farm profiles',
    permissions: [
      { key: 'customers.view', description: 'View customers and farm profiles', scopes: GRO },
      {
        key: 'customers.create',
        description: 'Register a customer or farm on their behalf',
        scopes: GRO,
      },
      { key: 'customers.update', description: 'Edit customer and farm profiles', scopes: GRO },
      {
        key: 'customers.verify',
        description: 'Approve/reject customer KYC documents',
        sensitive: true,
        scopes: GR,
      },
      {
        key: 'customers.suspend',
        description: 'Suspend a customer account',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'customers.merge',
        description: 'Merge a duplicate farm registration into an existing Farm ID',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'customers.credit_manage',
        description: 'Set customer credit limit and period',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'customers.export',
        description: 'Export customer and farm data',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'territories',
    label: 'Territories & pin codes',
    permissions: [
      {
        key: 'territories.manage',
        description: 'Manage territories and pin-code → node mapping',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'vendors',
    label: 'Vendor onboarding & KYC',
    permissions: [
      { key: 'vendors.view', description: 'View vendors and onboarding applications', scopes: GV },
      {
        key: 'vendors.update',
        description: 'Edit vendor profile and commercial terms',
        scopes: GV,
      },
      {
        key: 'vendors.kyc_review',
        description: 'Review vendor documents and certifications',
        scopes: GV,
      },
      {
        key: 'vendors.approve',
        description: 'Approve or reject vendor onboarding',
        sensitive: true,
        scopes: G,
      },
      { key: 'vendors.suspend', description: 'Suspend a vendor', sensitive: true, scopes: G },
      { key: 'vendors.export', description: 'Export vendor data', sensitive: true, scopes: G },
      {
        key: 'vendors.manage',
        description:
          'Maintain the warehouse vendor master and supplied SKUs (ownership model, unit QR)',
        scopes: G,
      },
      // D-79 vendor platform.
      {
        key: 'vendors.kyc_view',
        description: 'Open vendor KYC documents and unmasked KYC fields (every read audited)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'vendors.kyc_delete',
        description: 'Delete an applicant KYC record on their written request (DPDP, SoD)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'vendors.onboard',
        description:
          'Vendor links, sagas (retry / roll back), duplicate GSTIN and registry tasks, Invite Vendor Admin',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'vendors.agreements',
        description: 'Draft, send, withdraw, countersign and terminate vendor agreements',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'vendors.catalogue_review',
        description: 'Review vendor product information rows and catalogue corrections',
        scopes: G,
      },
    ],
  },
  {
    // D-79: quotations, rate cards, purchase orders and dispatches with vendors.
    module: 'procurement',
    label: 'Procurement',
    permissions: [
      {
        key: 'procurement.view',
        description: 'View quotations, rate cards, POs and dispatches',
        scopes: GW,
      },
      {
        key: 'procurement.manage',
        description: 'Decide quotations, draft and amend POs, rate cards, three-way match',
        scopes: G,
      },
      {
        key: 'procurement.approve',
        description: 'Approve, send back, reject, short-close or cancel a PO (not your own)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    // D-79: vendor liquidation ladders, programmes and day-180 returns.
    module: 'liquidation',
    label: 'Liquidation',
    permissions: [
      {
        key: 'liquidation.view',
        description: 'View flagged batches, ladders, programmes and reports',
        scopes: G,
      },
      {
        key: 'liquidation.approve',
        description: 'Approve or reject liquidation ladder edits and programme proposals',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'liquidation.approve_deep',
        description: 'Approve Tier 3 (deepest) liquidation markdowns (category manager)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    // D-79: Book a Sales Call leads routed to vendors.
    module: 'leads',
    label: 'Sales leads',
    permissions: [
      { key: 'leads.view', description: 'View the sales lead desk and SLA board', scopes: G },
      {
        key: 'leads.manage',
        description: 'Reassign leads and decide vendor lead disputes',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'catalogue',
    label: 'Product catalogue & categories',
    permissions: [
      { key: 'catalogue.view', description: 'View products and categories', scopes: GV },
      { key: 'catalogue.create', description: 'Create items, variants and categories', scopes: G },
      { key: 'catalogue.update', description: 'Edit catalogue content', scopes: G },
      {
        key: 'catalogue.manage',
        description: 'Manage brands: create, edit, activate/feature and delete',
        scopes: G,
      },
      {
        key: 'catalogue.publish',
        description: 'Publish or suspend a catalogue item',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'catalogue.corrections_approve',
        description: 'Approve vendor-raised corrections',
        scopes: GV,
      },
    ],
  },
  {
    module: 'pricing',
    label: 'Pricing, discounts & promotions',
    permissions: [
      { key: 'pricing.view', description: 'View price tiers, coupons and campaigns', scopes: GR },
      {
        key: 'pricing.manage',
        description: 'Draft price tiers, coupons and campaigns',
        scopes: GR,
      },
      {
        key: 'pricing.approve',
        description: 'Approve price tier creation or revision',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'pricing.override',
        description: 'Override the resolved price on a transaction',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
    ],
  },
  {
    module: 'inventory',
    label: 'Inventory & stock movements',
    permissions: [
      { key: 'inventory.view', description: 'View stock, batches and locations', scopes: ALL },
      {
        key: 'inventory.configure',
        description: 'Manage stock thresholds and inventory settings',
        sensitive: true,
        scopes: G,
      },
      { key: 'inventory.receive', description: 'Gate entry, receipt and put-away', scopes: GW },
      { key: 'inventory.pick', description: 'Pick, pack and scan out against FEFO', scopes: GW },
      {
        key: 'inventory.transfer',
        description: 'Initiate and receive inter-node transfers',
        scopes: GW,
      },
      {
        key: 'inventory.exception_raise',
        description: 'Raise a stock discrepancy or damage exception',
        scopes: GW,
      },
      {
        key: 'inventory.exception_approve',
        description: 'Approve an exception resolution (not the raiser or investigator)',
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'inventory.adjust_request',
        description:
          'Request a stock adjustment in the warehouse panel (never approve; Super Admin decides)',
        scopes: GW,
      },
      {
        key: 'inventory.adjust',
        description: 'Adjust stock quantity against an exception',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'inventory.adjust_major',
        description:
          'Approve large stock adjustments (approval matrix tier 2: ≥ 50 units, ≥ 5 % or ≥ ₹50,000)',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'inventory.quarantine_release',
        description: 'Release stock from quarantine',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'inventory.write_off',
        description: 'Disposition expired or destroyed stock',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'inventory.restock_request',
        description: 'Create and submit restock requests (procurement or warehouse transfer)',
        scopes: GW,
      },
      {
        key: 'inventory.restock_approve',
        description: 'Approve or reject restock requests',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'inventory.lifecycle_approve',
        description: 'Approve stock status lifecycle changes (Admin & Governance)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'warehouse',
    label: 'Warehouses (multi-warehouse setup)',
    permissions: [
      {
        key: 'warehouse.view',
        description: 'View warehouses, their setup, stock summary and team',
        scopes: GW,
      },
      {
        key: 'warehouse.configure',
        description: 'Edit warehouse details, service areas, storage, docks, calendar and rules',
        scopes: GW,
      },
      {
        key: 'warehouse.operate',
        description: 'Book dock doors and occupy or release yard slots',
        scopes: GW,
      },
      {
        key: 'warehouse.create',
        description: 'Create or discard warehouse drafts',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'warehouse.status_change',
        description: 'Activate, limit, deactivate or reactivate a warehouse',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'warehouse.team_manage',
        description: 'Invite or remove warehouse staff and manage their profiles',
        sensitive: true,
        scopes: GW,
      },
      {
        // D-78 D11: encrypted warehouse bank account (full number read is audited).
        key: 'warehouse.bank_manage',
        description: 'View the full warehouse bank account number and add or replace it',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    // D-78 D5: supplier invoice per GRN. Warehouse captures (inventory.receive); finance verifies and posts.
    module: 'accounting',
    label: 'Accounting',
    permissions: [
      // D-84 general ledger (accounting-service).
      {
        key: 'accounting.view',
        description: 'View accounts, journals, the general ledger and reports',
        scopes: G,
      },
      {
        key: 'accounting.manage',
        description: 'Manage accounts and parties; make manual journals and opening balances',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'accounting.approve',
        description: 'Approve or reject entries someone else made',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'accounting.close',
        description:
          'Lock months, ask to reopen one, change accounting settings, rebuild the test books',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'accounting.reopen',
        description:
          'Decide on reopening a locked month (works only with the Managing Director role)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'accounting.export',
        description: 'Download accounting reports and the CA pack',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'accounting.verify',
        description: 'Verify or reject supplier invoices against the GRN',
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'accounting.post',
        description: 'Approve and post verified supplier invoices',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'gate',
    label: 'Gate & weighbridge (W5)',
    permissions: [
      {
        key: 'gate.view',
        description: 'View the gate dashboard, inbound shipments, entries, weighments and passes',
        scopes: GW,
      },
      {
        key: 'gate.operate',
        description:
          'Create inbound shipments and ASNs, record gate entries, weighments and documents, issue passes',
        scopes: GW,
      },
      {
        key: 'gate.approve',
        description:
          'Approve, block, unblock or turn away vehicles; review weight overrides, holds and outward material',
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'gate.security',
        description: 'Record visitors, outward material and security checks',
        scopes: GW,
      },
      {
        key: 'gate.configure',
        description: 'Manage weighbridge scales and gate settings (tolerance, documents, slots)',
        sensitive: true,
        scopes: GW,
      },
    ],
  },
  {
    module: 'receiving',
    label: 'Receiving, inspection & GRN (W6)',
    permissions: [
      {
        key: 'receiving.inspect',
        description: 'Record receiving inspection checks and decide accepted / held quantities',
        scopes: GW,
      },
      { key: 'receiving.grn', description: 'Post the GRN of a received consignment', scopes: GW },
      {
        key: 'receiving.grn_approve',
        description: 'Approve or reject a GRN submitted for approval (approval matrix)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'receiving.debit_note_manage',
        description: 'Create, edit and submit vendor debit notes',
        scopes: GW,
      },
      {
        key: 'receiving.variance_approve',
        description: 'Approve or reject receiving variances (approval matrix)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'receiving.debit_note_approve',
        description: 'Approve or reject vendor debit notes (finance)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'labels',
    label: 'QR labels (W7)',
    permissions: [
      {
        key: 'labels.manage',
        description: 'Generate, print, reprint, verify and relabel QR labels; vendor barcode maps',
        scopes: GW,
      },
      {
        key: 'labels.reprint_approve',
        description: 'Approve or reject a label reprint request (approval matrix)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'putaway',
    label: 'Put-away (W8)',
    permissions: [
      { key: 'putaway.assign', description: 'Assign and prioritise put-away tasks', scopes: GW },
      {
        key: 'putaway.approve',
        description: 'Approve bin override / deviation requests (maker ≠ checker)',
        sensitive: true,
        scopes: GW,
      },
    ],
  },
  {
    module: 'floor',
    label: 'Floor moves (W8)',
    permissions: [
      { key: 'floor.move', description: 'Replenishment and bin-to-bin transfers', scopes: GW },
    ],
  },
  {
    module: 'counts',
    label: 'Cycle counts (W13)',
    permissions: [
      {
        key: 'counts.manage',
        description: 'Create, assign, schedule, freeze and unfreeze cycle counts',
        scopes: GW,
      },
      { key: 'counts.count', description: 'Count and recount assigned bins', scopes: GW },
    ],
  },
  {
    module: 'orders',
    label: 'Orders & fulfilment',
    permissions: [
      { key: 'orders.view', description: 'View orders and order history', scopes: ALL },
      { key: 'orders.create', description: 'Place an order on behalf of a customer', scopes: GRO },
      {
        key: 'orders.update',
        description: 'Update order details and fulfilment status',
        scopes: GWO,
      },
      { key: 'orders.cancel', description: 'Cancel an order', sensitive: true, scopes: GR },
      {
        key: 'orders.confirm',
        description: 'Confirm or reject a paid order awaiting admin review',
        sensitive: true,
        scopes: GR,
      },
      {
        key: 'orders.configure',
        description: 'Change order settings (payment window, review SLA, cancellation policy)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'orders.credit_release',
        description: 'Release a credit-held order',
        sensitive: true,
        scopes: G,
      },
      { key: 'orders.export', description: 'Export orders', sensitive: true, scopes: GR },
    ],
  },
  {
    module: 'returns',
    label: 'Returns & order exceptions',
    permissions: [
      { key: 'returns.view', description: 'View returns and exceptions', scopes: ALL },
      { key: 'returns.manage', description: 'Raise and process returns', scopes: GWO },
      {
        key: 'returns.approve',
        description: 'Approve or reject a return',
        sensitive: true,
        scopes: GR,
      },
      {
        key: 'returns.biological_approve',
        description: 'Cold-chain assessment for returned biologicals',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'wallet',
    label: 'Customer wallet & reward points',
    permissions: [
      {
        key: 'wallet.view',
        description: 'View customer wallets, points, journals and ledger checks',
        scopes: G,
      },
      {
        key: 'wallet.adjust',
        description: 'Request manual wallet / points adjustments; freeze or unfreeze a wallet',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'wallet.approve',
        description: 'Approve or reject a wallet / points adjustment (never your own)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'wallet.configure',
        description: 'Change wallet and reward-points rules (limits, rates, expiry)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'payments',
    label: 'Payments, refunds & settlements',
    permissions: [
      { key: 'payments.view', description: 'View payment transactions', scopes: GV },
      {
        key: 'payments.reconcile',
        description: 'Reconcile gateway and bank credits',
        sensitive: true,
        scopes: G,
      },
      { key: 'refunds.initiate', description: 'Initiate a refund', sensitive: true, scopes: GR },
      { key: 'refunds.approve', description: 'Approve a refund', sensitive: true, scopes: G },
      {
        key: 'invoices.view',
        description: 'View, search and download GST invoices and credit notes; retry a failed PDF',
        scopes: G,
      },
      {
        key: 'invoices.export',
        description: 'Export the GST invoice register (CSV)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'invoices.manage',
        description: 'Submit e-invoices for validation and draft credit-note requests',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'invoices.approve',
        description: 'Approve credit-note requests (issues the credit note and refund)',
        sensitive: true,
        scopes: G,
      },
      { key: 'settlements.view', description: 'View vendor settlements and payouts', scopes: GV },
      {
        key: 'settlements.manage',
        description: 'Vendor terms, payees, deductions, settlement runs and manual payouts',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'settlements.approve',
        description: 'Release the vendor payout batch',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'settlements.reverse',
        description: 'Reverse a settlement',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'settlements.export',
        description: 'Export settlement and finance data',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'sales',
    label: 'Sales calls & quotations',
    permissions: [
      { key: 'sales.view', description: 'View call-backs, leads and quotations', scopes: GRO },
      { key: 'sales.manage', description: 'Manage call-backs, visits and quotations', scopes: GRO },
      {
        key: 'sales.configure',
        description: 'Configure sales-call experts, availability, holidays, options and rules',
        scopes: G,
      },
    ],
  },
  {
    module: 'fulfilment',
    label: 'Order fulfilment (warehouse)',
    permissions: [
      {
        key: 'fulfilment.view',
        description: 'View fulfilment orders, tasks and exceptions',
        scopes: GW,
      },
      {
        key: 'fulfilment.manage',
        description: 'FEFO allocation, tasks, pick / pack / QC / stage, holds, final quantities',
        scopes: GW,
      },
      {
        key: 'fulfilment.reallocate',
        description: 'Move orders between warehouses: allocate, split, backorder, re-route',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'fulfilment.fefo_override',
        description: 'Pick a batch out of FEFO order (reason required)',
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'fulfilment.supervise',
        description:
          'Floor supervisor: resolve short picks, release / close / cancel waves, zone operators, approve consumables restock',
        sensitive: true,
        scopes: GW,
      },
    ],
  },
  {
    module: 'compliance',
    label: 'Regulated-sale compliance',
    permissions: [
      {
        key: 'compliance.review',
        description: 'Approve, hold or reject regulated orders (Rx, licence, restricted items)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'compliance.rule_approve',
        description: 'Approve licence & prescription rule versions (not the author)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'routing',
    label: 'Order routing rules',
    permissions: [
      {
        key: 'routing.manage',
        description: 'Create and change warehouse routing rules and throttles',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'logistics',
    label: 'Logistics, consignments & dispatch',
    permissions: [
      {
        key: 'logistics.consignment_view',
        description: 'View consignments and tracking',
        scopes: GWO,
      },
      {
        key: 'logistics.dispatch_assign',
        description: 'Assign driver, vehicle and route',
        scopes: GW,
      },
      {
        key: 'logistics.delivery_exception_manage',
        description: 'Manage failed/partial deliveries',
        scopes: GW,
      },
      {
        key: 'logistics.delivery_override',
        description: 'Complete a delivery without OTP (support override)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'logistics.fare_rate_manage',
        description: 'Change per-kilometre fare rates (D-67 driver rate cards)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'logistics.fleet_manage',
        description: 'Manage carriers, vehicles and drivers',
        scopes: GW,
      },
      {
        key: 'logistics.delivery_confirm',
        description: 'Deliver an assigned shipment with the customer OTP and proof of delivery',
        scopes: GW,
      },
      {
        key: 'logistics.custody_ack',
        description: 'Confirm or send back a driver pickup / drop custody at the node (D-67)',
        scopes: GW,
      },
      {
        key: 'logistics.assets_manage',
        description: 'Manage cold-chain assets: shippers, loggers, calibrations, cleaning (D-67)',
        scopes: GW,
      },
      {
        key: 'logistics.exceptions_manage',
        description: 'View, acknowledge and resolve logistics control-tower exceptions (D-67)',
        scopes: GW,
      },
      {
        key: 'logistics.settings_manage',
        description: 'Change driver-app settings and resync logistics projections (D-67)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'logistics.statements_view',
        description: 'View driver earning statements, payouts and the TDS report (D-67)',
        scopes: GW,
      },
      {
        key: 'logistics.statements_approve',
        description:
          'Adjust, hold, reject and approve driver statements for payout (D-67; never your own adjustment)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'logistics.payout_release',
        description:
          "Pay approved driver statements by hand and record the bank reference; sees the driver's account number (D-67; never the approver)",
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'logistics.bank_change_approve',
        description:
          'Approve or reject a driver bank account change after the cooling period (D-67)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'delivery_rates',
    label: 'Delivery fee rates (D-80)',
    permissions: [
      {
        key: 'delivery_rates.view',
        description: 'View delivery fee rates, lanes, publishes and the simulator',
        scopes: G,
      },
      {
        key: 'delivery_rates.manage',
        description:
          'Edit draft delivery rates, fuel price, PIN locations and lanes; request a publish',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'delivery_rates.approve',
        description: 'Approve or reject a delivery rate publish (never your own request)',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'delivery_margin',
    label: 'Delivery margin (D-80)',
    permissions: [
      {
        key: 'delivery_margin.view',
        description: 'View delivery fees against the real trip cost',
        scopes: G,
      },
    ],
  },
  {
    module: 'drivers',
    label: 'Driver app & fleet',
    permissions: [
      {
        key: 'drivers.view',
        description: 'View drivers, vehicles and documents',
        // D-67: WAREHOUSE too (supervisors see the drivers and vehicles of their warehouse).
        scopes: GWO,
      },
      {
        key: 'drivers.manage',
        description: 'Verify, activate or suspend logistics partners',
        sensitive: true,
        scopes: GR,
      },
      {
        key: 'drivers.pod_submit',
        description: 'Submit delivery OTP, POD and evidence',
        scopes: ['OWN'],
      },
      {
        key: 'drivers.documents_review',
        description:
          'Approve or reject driver and vehicle documents (D-67; the reviewer is never the uploader)',
        scopes: GW,
      },
    ],
  },
  {
    module: 'cold_chain',
    label: 'Cold-chain & temperature alerts',
    permissions: [
      { key: 'cold_chain.view', description: 'View temperature readings and alerts', scopes: GWO },
      { key: 'cold_chain.manage', description: 'Acknowledge and manage excursions', scopes: GW },
    ],
  },
  {
    module: 'quality',
    label: 'Quality holds, deviations & recalls',
    permissions: [
      { key: 'quality.view', description: 'View holds, deviations and CAPA', scopes: GW },
      {
        key: 'quality.hold_create',
        description: 'Place a quality hold',
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'quality.hold_release',
        description: 'Release a quality hold',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'quality.release_local',
        description:
          'Release QC-hold stock at a warehouse after GRN when the batch is RELEASED or its COA is valid (handheld)',
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'quality.deviation_close',
        description: 'Close a deviation',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'quality.recall_initiate',
        description: 'Initiate a recall',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'quality.recall_approve',
        description: 'Approve a recall',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      // D-60 quality-service (W16.09 / W16.08).
      {
        key: 'quality.spec_manage',
        description: 'Set SKU specification limits and release mode',
        sensitive: true,
        scopes: G,
      },
      { key: 'quality.lab_manage', description: 'Manage the laboratory list', scopes: G },
    ],
  },
  {
    module: 'traceability',
    label: 'COA, batch & traceability',
    permissions: [
      { key: 'traceability.coa_view', description: 'View certificates of analysis', scopes: ALL },
      {
        // D-60: warehouse QA enters results / uploads COAs at their warehouse (approval stays G).
        key: 'traceability.coa_publish',
        description: 'Publish a COA against a consignment',
        sensitive: true,
        scopes: GW,
      },
      { key: 'traceability.coa_verify', description: 'Verify a COA', sensitive: true, scopes: G },
      {
        key: 'traceability.batch_export',
        description: 'Export batch traceability',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'prescriptions',
    label: 'Prescriptions & veterinary',
    permissions: [
      {
        key: 'prescriptions.view',
        description: 'View prescriptions and consultations',
        sensitive: true,
        scopes: GRO,
      },
      {
        key: 'prescriptions.manage',
        description: 'Write, countersign or cancel prescriptions',
        sensitive: true,
        scopes: ['OWN'],
      },
      {
        key: 'prescriptions.export',
        description: 'Export prescription data',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'loyalty',
    label: 'Membership, wallet & loyalty',
    permissions: [
      { key: 'loyalty.view', description: 'View tiers, points and wallets', scopes: GR },
      {
        key: 'loyalty.manage',
        description: 'Configure tiers, rules and adjustments',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    module: 'recurring_orders',
    label: 'Recurring orders',
    permissions: [
      { key: 'recurring_orders.view', description: 'View repeat schedules', scopes: GRO },
      {
        key: 'recurring_orders.manage',
        description: 'Pause, amend or cancel schedules',
        scopes: GRO,
      },
    ],
  },
  {
    module: 'home_layout',
    label: 'App home & categories layout (server-driven UI)',
    permissions: [
      { key: 'home_layout.view', description: 'View layouts, preview and history', scopes: G },
      {
        key: 'home_layout.manage',
        description: 'Create and edit draft layouts, reorder sections, run the ref check',
        scopes: G,
      },
      {
        key: 'home_layout.publish',
        description: 'Publish, schedule or roll back the live layout',
        scopes: G,
      },
    ],
  },
  {
    module: 'content',
    label: 'Content, news & knowledge base',
    permissions: [
      { key: 'content.view', description: 'View articles and drafts', scopes: G },
      { key: 'content.manage', description: 'Create and edit content', scopes: G },
      {
        key: 'content.review',
        description: 'Clinical sign-off of alerts and clinical content (verified vet reviewer)',
        scopes: G,
      },
      { key: 'content.publish', description: 'Publish or unpublish content', scopes: G },
    ],
  },
  {
    module: 'reviews',
    label: 'Product reviews & ratings',
    permissions: [
      { key: 'reviews.view', description: 'View reviews, reports and review analytics', scopes: G },
      {
        key: 'reviews.moderate',
        description: 'Approve, reject, hide or restore reviews and resolve reports',
        scopes: G,
      },
    ],
  },
  {
    module: 'support',
    label: 'Support tickets & live chat',
    permissions: [
      { key: 'support.view', description: 'View the ticket queue, tickets and chats', scopes: GRO },
      {
        key: 'support.manage',
        description: 'Claim, reply, add notes, change status / priority, log phone tickets',
        scopes: GRO,
      },
      { key: 'support.assign', description: 'Assign / reassign tickets to agents', scopes: G },
      {
        key: 'support.escalate',
        description: 'Escalate tickets to another team (e.g. vet)',
        scopes: G,
      },
      {
        key: 'support.configure',
        description:
          'Topics, priority rules, SLA policies, calendars, agents, canned replies, settings',
        scopes: G,
      },
    ],
  },
  {
    module: 'faq',
    label: 'Help center FAQ',
    permissions: [
      { key: 'faq.manage', description: 'Create, edit, hide and reorder FAQs', scopes: G },
    ],
  },
  {
    module: 'legal',
    label: 'Legal pages',
    permissions: [
      {
        key: 'legal.manage',
        description: 'Draft and publish Privacy Policy, Terms and other legal pages',
        scopes: G,
      },
    ],
  },
  {
    module: 'notifications',
    label: 'Notifications',
    permissions: [
      { key: 'notifications.view', description: 'View templates and delivery logs', scopes: G },
      {
        key: 'notifications.manage',
        description: 'Manage templates and send campaigns',
        scopes: G,
      },
    ],
  },
  {
    module: 'reports',
    label: 'Reports & data export',
    permissions: [
      { key: 'reports.view', description: 'View reports', scopes: ALL },
      { key: 'reports.export', description: 'Export reports', sensitive: true, scopes: ALL },
    ],
  },
  {
    module: 'settings',
    label: 'System settings & integrations',
    permissions: [
      { key: 'settings.view', description: 'View system configuration', scopes: G },
      {
        key: 'settings.manage',
        description: 'Change system configuration',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'integrations.manage',
        description: 'Manage integration credentials and status',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
    ],
  },
  {
    // D-63 vet-service. A warehouse-scoped grant covers the vets of that warehouse only;
    // freelance vets need a GLOBAL grant.
    module: 'vets',
    label: 'Vets & consultations',
    permissions: [
      {
        key: 'vets.view',
        description: 'View vet profiles, freelance applications and availability',
        scopes: GW,
      },
      {
        key: 'vets.manage',
        description:
          'Create and edit vet profiles, documents and availability; approve or reject applications; block vets',
        sensitive: true,
        scopes: GW,
      },
      {
        key: 'vets.consult',
        description:
          'Work as a vet: own profile, presence, availability, consultations, chat and prescriptions',
        sensitive: true,
        scopes: ['OWN'],
      },
      {
        key: 'vets.configure',
        description: 'Vet settings and option lists (languages, specialities, tags)',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'vets.labs',
        description:
          'Lab catalog, pickup slots and lab bookings: status updates, results entry and release',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    // D-66 search-service. What staff FIND is governed by the domain keys (catalogue.view,
    // warehouse.view, inventory.view, orders.view, vets.view / vets.consult); this key is the
    // operations console only.
    module: 'search',
    label: 'Search',
    permissions: [
      {
        key: 'search.admin',
        description: 'Search indexes: health, reindex, failed tasks and search analytics',
        scopes: G,
      },
    ],
  },
  {
    // D-73 ads-service: staff side of Ad & Campaign Management (P18 Ad Ops, P19 content reviewer,
    // Clinical Lead, P16 finance). Rate cards are approved by the Super Admin only (§17).
    module: 'ads',
    label: 'Ads',
    permissions: [
      {
        key: 'ads.view',
        description: 'View ad bookings, advertisers, placements, rate cards, wallets and results',
        scopes: G,
      },
      {
        key: 'ads.authorize',
        description:
          'Authorise ad bookings (gate 1: KYC, licences, capacity); pause and resume ads',
        scopes: G,
      },
      {
        key: 'ads.validate',
        description: 'Validate ad content (gate 2): approve, return or send to the Clinical Lead',
        scopes: G,
      },
      {
        key: 'ads.clinical_review',
        description: 'Clinical Lead review of prescription and disease ads',
        scopes: G,
      },
      {
        key: 'ads.configure',
        description: 'Maintain advertisers, placements, banned and claim words; propose rate cards',
        scopes: G,
      },
      {
        key: 'ads.rates_approve',
        description: 'Approve or reject a proposed ad rate card',
        sensitive: true,
        assignable: false,
        scopes: G,
      },
      {
        key: 'ads.adjust',
        description: 'Request ad credits, make-goods and ad wallet refunds',
        sensitive: true,
        scopes: G,
      },
      {
        key: 'ads.adjust_approve',
        description: 'Approve, reject and mark paid ad credits, make-goods and ad wallet refunds',
        sensitive: true,
        scopes: G,
      },
    ],
  },
  {
    // D-73: a vendor user acts only for the advertisers named by their VENDOR-scoped roles.
    module: 'vendor_ads',
    label: 'Vendor ads',
    permissions: [
      {
        key: 'vendor_ads.view',
        description: 'Vendor: see own ad bookings, ad wallet, invoices and reports',
        scopes: V,
      },
      {
        key: 'vendor_ads.manage',
        description: 'Vendor: book and pay for ads, build creatives, top up the ad wallet',
        scopes: V,
      },
    ],
  },
  {
    // D-79: vendor portal. VENDOR scope only: every key acts for the vendor named by the grant.
    module: 'vendor_portal',
    label: 'Vendor portal',
    permissions: [
      {
        key: 'vendor_portal.view',
        description: 'Vendor: dashboard, stock, consignments, catalogue, scorecard, search',
        scopes: V,
      },
      {
        key: 'vendor_portal.manage',
        description: 'Vendor: product information, corrections, discrepancies, damage elections',
        scopes: V,
      },
      {
        key: 'vendor_portal.team_manage',
        description: 'Vendor: add and remove portal users and their roles (Vendor Admin)',
        scopes: V,
      },
      {
        key: 'vendor_portal.agreements',
        description: 'Vendor: accept or decline agreements (authorised signatory)',
        scopes: V,
      },
      {
        key: 'vendor_portal.licences',
        description: 'Vendor: upload licences, renewals and certifications',
        scopes: V,
      },
      {
        key: 'vendor_portal.procurement',
        description: 'Vendor: quotations, rate card, PO dispatches and documents',
        scopes: V,
      },
      {
        key: 'vendor_portal.liquidation',
        description: 'Vendor: liquidation ladders and programme proposals',
        scopes: V,
      },
      {
        key: 'vendor_portal.reports',
        description: 'Vendor: reports, exports and schedules, demand insights',
        scopes: V,
      },
    ],
  },
  {
    module: 'vendor_finance',
    label: 'Vendor finance',
    permissions: [
      {
        key: 'vendor_finance.view',
        description: 'Vendor: settlements, statements, credit notes, payouts',
        scopes: V,
      },
      {
        key: 'vendor_finance.manage',
        description: 'Vendor: upload tax invoices for settlement',
        scopes: V,
      },
    ],
  },
  {
    module: 'vendor_leads',
    label: 'Vendor leads',
    permissions: [
      {
        key: 'vendor_leads.view',
        description: 'Vendor: sales leads, funnel and digest',
        scopes: V,
      },
      {
        key: 'vendor_leads.manage',
        description: 'Vendor: assign leads, reps, availability, assisted orders, disputes',
        scopes: V,
      },
      {
        key: 'vendor_leads.field',
        description: 'Vendor field executive: own leads, visits, slots and assisted orders',
        scopes: V,
      },
    ],
  },
];

export interface FlatPermission {
  key: string;
  module: string;
  action: string;
  description: string;
  isSensitive: boolean;
  assignable: boolean;
  allowedScopes: PermissionScope[];
  sortOrder: number;
}

/** Flattened catalog, in display order. */
export const PERMISSIONS: readonly FlatPermission[] = PERMISSION_CATALOG.flatMap(
  (group, groupIndex) =>
    group.permissions.map((permission, index) => {
      const dot = permission.key.indexOf('.');
      return {
        key: permission.key,
        module: group.module,
        action: permission.key.slice(dot + 1),
        description: permission.description,
        isSensitive: permission.sensitive ?? false,
        assignable: permission.assignable ?? true,
        allowedScopes: [...(permission.scopes ?? G)],
        sortOrder: groupIndex * 100 + index,
      };
    }),
);

export const PERMISSION_KEYS: ReadonlySet<string> = new Set(PERMISSIONS.map((p) => p.key));

export type PermissionKey = (typeof PERMISSIONS)[number]['key'];

/** The only seeded role. Holds every permission (including non-assignable ones) at GLOBAL scope. */
export const SUPER_ADMIN_ROLE = {
  key: 'super_admin',
  name: 'Super Admin',
  description:
    'Platform configuration and access governance. Sole authority for inventory adjustment, price override, settlement reversal, quarantine release and role changes. Fully audited.',
  audience: 'INTERNAL',
  isSystem: true,
  mfaRequired: true,
  /** null = ADMIN_SESSION_IDLE_MINUTES (D-65). */
  sessionIdleMinutes: null,
} as const;

/**
 * D-79: the four FIXED vendor roles (CRD §20.2), seeded by `db:seed` (system roles: their
 * permissions change only here). "Vendor Admin" = holds `vendor_portal.team_manage` at the vendor.
 */
export const VENDOR_ROLE_TEMPLATES = [
  {
    key: 'vendor_admin',
    name: 'Vendor Administrator',
    description: 'Everything in the vendor portal, including team, agreements and finance.',
    permissions: [
      'vendor_portal.view',
      'vendor_portal.manage',
      'vendor_portal.team_manage',
      'vendor_portal.agreements',
      'vendor_portal.licences',
      'vendor_portal.procurement',
      'vendor_portal.liquidation',
      'vendor_portal.reports',
      'vendor_finance.view',
      'vendor_finance.manage',
      'vendor_leads.view',
      'vendor_leads.manage',
      'vendor_ads.view',
      'vendor_ads.manage',
    ],
  },
  {
    key: 'vendor_marketing',
    name: 'Vendor Marketing',
    description: 'Ads, liquidation, leads and reports. No settlements, team or agreements.',
    permissions: [
      'vendor_portal.view',
      'vendor_portal.liquidation',
      'vendor_portal.reports',
      'vendor_leads.view',
      'vendor_leads.manage',
      'vendor_ads.view',
      'vendor_ads.manage',
    ],
  },
  {
    key: 'vendor_viewer',
    name: 'Vendor Viewer',
    description: 'Read-only view of the vendor portal.',
    permissions: [
      'vendor_portal.view',
      'vendor_finance.view',
      'vendor_leads.view',
      'vendor_ads.view',
    ],
  },
  {
    key: 'vendor_field_exec',
    name: 'Vendor Field Executive',
    description: 'Field app: own leads, visits, slots and assisted orders.',
    permissions: ['vendor_leads.view', 'vendor_leads.field'],
  },
] as const;

/**
 * D-84: fixed INTERNAL finance roles, seeded by `db:seed` like the vendor ones. Their keys carry
 * rules of their own in accounting-service: only the Managing Director reopens a month, and the
 * Chartered Accountant is refused on every write.
 */
export const FINANCE_ROLE_TEMPLATES = [
  {
    key: MANAGING_DIRECTOR_ROLE,
    name: 'Managing Director',
    description: 'Reads the books and decides on reopening a locked month.',
    permissions: ['accounting.view', 'accounting.reopen'],
  },
  {
    key: CHARTERED_ACCOUNTANT_ROLE,
    name: 'Chartered Accountant',
    description: 'Read-only login for the outside accountant: books, reports and downloads.',
    permissions: ['accounting.view', 'accounting.export'],
  },
] as const;

/** D-79 Last Vendor Admin rule: the permission that makes a user a Vendor Admin. */
export const VENDOR_ADMIN_PERMISSION = 'vendor_portal.team_manage';
