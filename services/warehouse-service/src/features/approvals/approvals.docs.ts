import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { IF_VERSION, wmsDoc } from '../../docs/shared.js';
import { APPROVAL_SUBJECTS, APPROVER_PERMISSIONS } from './approvals.rules.js';

export const APPROVALS_AREA = 'Approval matrix';

const tier = Joi.object({
  tier: Joi.number().integer().example(2),
  minUnits: Joi.number().integer().allow(null).example(50),
  minPct: Joi.number().allow(null).example(5),
  minValue: Joi.number().allow(null).example(50000),
  permission: Joi.string()
    .valid(...APPROVER_PERMISSIONS)
    .example('inventory.adjust_major'),
  label: Joi.string().example('Super Admin'),
}).meta({ className: 'WmsApprovalTier' });

const subject = Joi.object({
  subject: Joi.string().valid(...APPROVAL_SUBJECTS),
  tiers: Joi.array().items(tier),
  version: Joi.number().integer().description('0 = code defaults, never saved'),
  isDefault: Joi.boolean(),
  updatedBy: Joi.string().allow(null),
  updatedAt: Joi.string().allow(null),
}).meta({ className: 'WmsApprovalSubject' });

const RULE =
  'Admin only, tiered by size (D-74): tier 1 applies to every request; a higher tier applies when ANY of its thresholds (units, % of system quantity, ₹ value at selling price else MRP) is reached; the highest matching tier names the GLOBAL permission the approver needs. Checked at submit and again at approve; the approver is never the requester.';

export const APPROVALS_DOCS = {
  list: wmsDoc('admin', APPROVALS_AREA, 'Approval matrix by subject', 'inventory.configure', {
    data: Joi.array().items(subject),
    description: `${RULE} Subjects: ${APPROVAL_SUBJECTS.join(', ')}.`,
  }),
  replace: wmsDoc(
    'admin',
    APPROVALS_AREA,
    'Replace the tiers of one subject',
    'inventory.configure',
    {
      data: subject,
      errors: [409, 422],
      description: `${RULE} Tiers are numbered 1..n without gaps; tier 1 has no thresholds; permissions are limited to GLOBAL approver keys. ${IF_VERSION} Audited.`,
      requestExample: {
        expectedVersion: 0,
        tiers: [
          { tier: 1, permission: 'inventory.adjust', label: 'Inventory admin' },
          {
            tier: 2,
            minUnits: 50,
            minPct: 5,
            minValue: 50000,
            permission: 'inventory.adjust_major',
            label: 'Super Admin',
          },
        ],
      },
    },
  ),
} satisfies Record<string, RouteDocs>;
