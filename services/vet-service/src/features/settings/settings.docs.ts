import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_STAFF_GLOBAL,
  IF_MATCH_HEADER,
  VERSION_CONFLICT,
  adminTag,
} from '../../docs/shared.js';

export const SETTINGS_AREA = 'Settings';
const tag = adminTag(SETTINGS_AREA);

const SettingViewSchema = Joi.object({
  key: Joi.string().required(),
  value: Joi.alternatives(Joi.number(), Joi.string()).required(),
  default: Joi.alternatives(Joi.number(), Joi.string()).required(),
  isDefault: Joi.boolean().required(),
  version: Joi.number().integer().required(),
  description: Joi.string().required(),
  updatedBy: Joi.string().allow(null).required(),
  updatedAt: Joi.string().isoDate().allow(null).required(),
}).meta({ className: 'VetSetting' });

const EXAMPLE = {
  key: 'topRatedMinRating',
  value: 4.7,
  default: 4.7,
  isDefault: true,
  version: 0,
  description: '"Top Rated" badge: minimum average rating (1–5).',
  updatedBy: null,
  updatedAt: null,
};

export const settingsDocs = {
  list: {
    tag,
    summary: 'Vet settings',
    description:
      'Every typed rule with its effective value and code default (`isDefault`), the row `version` to send as If-Match (0 = still the default).',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.configure',
    success: {
      status: 200,
      description: 'Settings',
      data: Joi.array().items(SettingViewSchema),
      example: { success: true, data: [EXAMPLE] },
    },
  },
  put: {
    tag,
    summary: 'Change one vet setting',
    description:
      'Validated per key (422 with the rule). `If-Match` = the version you read (0 while the key is still the default). Audited; caches are dropped after commit.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.configure',
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { value: 4.5 },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Changed',
      data: SettingViewSchema,
      example: {
        success: true,
        data: { ...EXAMPLE, value: 4.5, isDefault: false, version: 1 },
      },
    },
  },
} satisfies Record<string, RouteDocs>;
