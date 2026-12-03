import type { RouteDocs } from '@farmx/common/server';

import { AUTH_GLOBAL, IDS, tagOf } from '../../docs/shared.js';

export const CHECKLISTS_AREA = 'Checklists';

const template = {
  id: IDS.checklist,
  code: 'REEFER_V2',
  name: 'Reefer start checks',
  appliesTo: 'REFRIGERATED',
  items: [
    {
      key: 'reefer_running',
      label: 'Reefer unit running',
      kind: 'CHECK',
      required: true,
      blocking: true,
      coldOnly: true,
    },
    {
      key: 'precool_c',
      label: 'Cargo box pre-cooled',
      kind: 'NUMBER',
      required: true,
      blocking: true,
      coldOnly: true,
      min: 2,
      max: 8,
      unit: '°C',
    },
  ],
  status: 'ACTIVE',
  version: 0,
  updatedBy: IDS.staff,
  updatedAt: '2026-12-03T06:00:00.000Z',
};

const ITEMS =
  'Items: `key`, `label`, `kind` CHECK | NUMBER (`min` / `max` / `unit`), `required`, `blocking` (a failed item stops the shift), `coldOnly` (a failed item only blocks cold loads). The newest ACTIVE template per kind (ALL / REFRIGERATED) is used at shift start; without one the built-in default applies.';

export const checklistsDocs: { list: RouteDocs; create: RouteDocs; update: RouteDocs } = {
  list: {
    tag: tagOf('admin', CHECKLISTS_AREA),
    summary: 'Start-of-shift checklist templates',
    description: ITEMS,
    auth: AUTH_GLOBAL,
    permission: 'logistics.settings_manage',
    success: {
      status: 200,
      description: 'Templates',
      example: { success: true, data: [template] },
    },
  },
  create: {
    tag: tagOf('admin', CHECKLISTS_AREA),
    summary: 'Create a checklist template',
    description: ITEMS,
    auth: AUTH_GLOBAL,
    permission: 'logistics.settings_manage',
    requestExample: {
      code: 'REEFER_V2',
      name: 'Reefer start checks',
      appliesTo: 'REFRIGERATED',
      items: template.items,
    },
    success: { status: 201, description: 'Created', example: { success: true, data: template } },
    errors: [409, 422],
    errorExamples: {
      409: { message: 'Code REEFER_V2 is already used', details: { reason: 'CODE_TAKEN' } },
    },
  },
  update: {
    tag: tagOf('admin', CHECKLISTS_AREA),
    summary: 'Change or retire a checklist template',
    description: `Optimistic lock (\`expectedVersion\`), reason, audit. \`status: RETIRED\` stops using it. ${ITEMS}`,
    auth: AUTH_GLOBAL,
    permission: 'logistics.settings_manage',
    requestExample: { status: 'RETIRED', expectedVersion: 0, reason: 'Replaced by REEFER_V3' },
    success: {
      status: 200,
      description: 'Updated',
      example: { success: true, data: { ...template, status: 'RETIRED', version: 1 } },
    },
    errors: [404, 409, 422],
  },
};
