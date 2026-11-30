import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import {
  AUTH_STAFF,
  AUTH_STAFF_GLOBAL,
  IF_MATCH_HEADER,
  VERSION_CONFLICT,
  adminTag,
} from '../../docs/shared.js';
import { OPTION_KINDS } from './options.types.js';

export const OPTIONS_AREA = 'Option lists';
const tag = adminTag(OPTIONS_AREA);

const OptionViewSchema = Joi.object({
  id: Joi.string().required(),
  kind: Joi.string()
    .valid(...OPTION_KINDS)
    .required(),
  code: Joi.string().required(),
  label: Joi.string().required(),
  sortOrder: Joi.number().integer().required(),
  active: Joi.boolean().required(),
  meta: Joi.object({ productionTypes: Joi.array().items(Joi.string()) }).required(),
  version: Joi.number().integer().required(),
  updatedAt: Joi.string().isoDate().required(),
}).meta({ className: 'VetOption' });

const OPTION = {
  id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9101',
  kind: 'SPECIALITY',
  code: 'LAYERS',
  label: 'Layers',
  sortOrder: 10,
  active: true,
  meta: { productionTypes: ['LAYER', 'LAYER_BREEDER'] },
  version: 0,
  updatedAt: '2026-11-28T05:00:00.000Z',
};

export const optionsDocs = {
  list: {
    tag,
    summary: 'Option lists (languages, specialities, tags)',
    description:
      'Every option, active or not. Profiles, filters and reviews store the `code`; the `label` is display text. Only English and Hindi languages are seeded; add others here.',
    auth: AUTH_STAFF,
    permission: 'vets.view',
    success: {
      status: 200,
      description: 'Options',
      data: Joi.array().items(OptionViewSchema),
      example: { success: true, data: [OPTION] },
    },
  },
  create: {
    tag,
    summary: 'Add an option',
    description:
      '`code` is UPPER_SNAKE and immutable. SPECIALITY `meta.productionTypes` matches farm production types (vet ↔ farm ranking).',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.configure',
    errors: [409, 422],
    requestExample: {
      kind: 'SPECIALITY',
      code: 'LAYERS',
      label: 'Layers',
      sortOrder: 10,
      meta: { productionTypes: ['LAYER', 'LAYER_BREEDER'] },
    },
    errorExamples: {
      409: {
        message: 'SPECIALITY LAYERS already exists',
        details: { reason: 'OPTION_CODE_TAKEN' },
      },
    },
    success: {
      status: 201,
      description: 'Created',
      data: OptionViewSchema,
      example: { success: true, data: OPTION },
    },
  },
  update: {
    tag,
    summary: 'Edit or deactivate an option',
    description:
      'Label, order, `active` and meta. An inactive option can no longer be chosen; profiles that still carry its code keep showing the label.',
    auth: AUTH_STAFF_GLOBAL,
    permission: 'vets.configure',
    headers: IF_MATCH_HEADER,
    errors: [400, 404, 409, 422],
    requestExample: { label: 'Layer health' },
    errorExamples: { 409: VERSION_CONFLICT },
    success: {
      status: 200,
      description: 'Updated',
      data: OptionViewSchema,
      example: { success: true, data: { ...OPTION, label: 'Layer health', version: 1 } },
    },
  },
} satisfies Record<string, RouteDocs>;
