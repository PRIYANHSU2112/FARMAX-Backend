import Joi from 'joi';

import { EXPECTED_VERSION, ID, PAGE, REASON, idParams } from '../../middleware/http.js';
import { CTAS, TEMPLATES } from './creatives.rules.js';

const UPLOAD_CODES = [
  'P1_HOME_HERO',
  'P2_CATEGORY_BANNER',
  'P4_FEED_CARD',
  'P5_INTERSTITIAL',
  'P6_CLEARANCE',
] as const;
const FRACTION = Joi.number().min(0).max(1).required();
const RECEIPT = Joi.string().trim().max(4000);
/** The fonts the Studio offers (Latin only: no Telugu layer). */
export const FONTS = ['Urbanist', 'Inter', 'Poppins', 'Roboto', 'Noto Sans'] as const;

export const LAYERS = Joi.object({
  headline: Joi.string().trim().min(2).max(60).required(),
  subline: Joi.string().trim().max(90).allow(null, ''),
  cta: Joi.string()
    .valid(...CTAS)
    .required(),
  textBoxes: Joi.array()
    .items(Joi.object({ x: FRACTION, y: FRACTION, w: FRACTION, h: FRACTION }))
    .max(10)
    .default([])
    .description('Where text sits, as fractions of the canvas (text density check).'),
});

export const listCreativesSchema = { querystring: Joi.object(PAGE) };
export const creativeIdSchema = idParams;

export const createCreativeSchema = {
  body: Joi.object({
    name: Joi.string().trim().min(2).max(80).required(),
    source: Joi.string().valid('STUDIO', 'UPLOAD').required(),
    templateCode: Joi.string().valid(...TEMPLATES.map((t) => t.code)),
    format: Joi.string().valid('IMAGE', 'VIDEO').required(),
    productId: ID,
    variantId: ID,
    layers: LAYERS.required(),
  }),
};

export const updateCreativeSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    name: Joi.string().trim().min(2).max(80),
    templateCode: Joi.string()
      .valid(...TEMPLATES.map((t) => t.code))
      .allow(null),
    productId: ID.allow(null),
    variantId: ID.allow(null),
    layers: LAYERS,
  }),
};

export const renditionsSchema = {
  ...idParams,
  body: Joi.object({
    expectedVersion: EXPECTED_VERSION,
    items: Joi.array()
      .items(
        Joi.object({
          placementCode: Joi.string()
            .valid(...UPLOAD_CODES)
            .required(),
          receipt: RECEIPT.required().description(
            '`receipt` of the media upload (purpose ad_creative)',
          ),
          posterReceipt: RECEIPT.description('VIDEO only: the poster image upload'),
        }),
      )
      .max(UPLOAD_CODES.length)
      .unique('placementCode'),
    remove: Joi.array()
      .items(Joi.string().valid(...UPLOAD_CODES))
      .max(UPLOAD_CODES.length)
      .unique(),
  }).or('items', 'remove'),
};

export const brandKitSchema = {
  body: Joi.object({
    logoReceipt: RECEIPT.description('`receipt` of an ad_creative image upload'),
    removeLogo: Joi.boolean(),
    colors: Joi.array()
      .items(Joi.string().pattern(/^#[0-9A-Fa-f]{6}$/))
      .max(6)
      .default([]),
    fonts: Joi.array()
      .items(Joi.string().valid(...FONTS))
      .max(3)
      .unique()
      .default([]),
  }).oxor('logoReceipt', 'removeLogo'),
};

export const listTermsSchema = {
  querystring: Joi.object({
    kind: Joi.string().valid('BANNED_WORD', 'PROHIBITED_CLAIM', 'DISEASE_TERM'),
    q: Joi.string().trim().min(1).max(80),
    ...PAGE,
  }),
};

export const createTermSchema = {
  body: Joi.object({
    kind: Joi.string().valid('BANNED_WORD', 'PROHIBITED_CLAIM', 'DISEASE_TERM').required(),
    term: Joi.string().trim().min(2).max(80).required(),
    suggestion: Joi.string().trim().max(160).description('Claims only: the label-safe wording'),
    note: Joi.string().trim().max(300),
  }),
};

export const deleteTermSchema = { ...idParams, body: Joi.object({ reason: REASON.required() }) };
