import type { RouteDocs } from '@farmx/common/server';
import Joi from 'joi';

import { AUTH_FARMER, farmerTag } from '../../docs/shared.js';
import { ReviewSchema } from '../reviews/index.js';

export const DIRECTORY_AREA = 'Find a vet';
const tag = farmerTag(DIRECTORY_AREA);

const CodeLabel = Joi.object({ code: Joi.string().required(), label: Joi.string().required() });
const ModeViewSchema = Joi.object({
  mode: Joi.string().valid('VOICE', 'CHAT', 'VIDEO').required(),
  available: Joi.boolean().required(),
  reason: Joi.string().valid('COMING_SOON', 'NO_TELEPHONY_VENDOR').allow(null).required(),
}).meta({ className: 'VetConsultMode' });

/** C-21a "Book for later" / C-21b vet card. */
export const VetCardSchema = Joi.object({
  vetId: Joi.string().required(),
  name: Joi.string().required(),
  photoUrl: Joi.string().allow(null).required(),
  degrees: Joi.array().items(Joi.string()).required(),
  title: Joi.string().allow(null).required(),
  registration: Joi.object({ council: Joi.string(), no: Joi.string() }).required(),
  verifiedUntilYear: Joi.number().integer().allow(null).required(),
  badge: Joi.string().valid('TOP_RATED').allow(null).required(),
  specialities: Joi.array().items(CodeLabel).required(),
  languages: Joi.array().items(CodeLabel).required(),
  rating: Joi.number().allow(null).required(),
  reviewCount: Joi.number().integer().required(),
  consultCount: Joi.number().integer().required(),
  fee: Joi.string().required().description('₹ per consult, e.g. "299.00"'),
  modes: Joi.array().items(Joi.string()).required(),
  online: Joi.boolean().allow(null).required(),
  nextSlot: Joi.object({
    start: Joi.string().isoDate().required(),
    time: Joi.string().required().description('IST "HH:MM"'),
    isToday: Joi.boolean().required().description('"Today 2:00 PM" label'),
  })
    .allow(null)
    .required(),
}).meta({ className: 'VetCard' });

export const HomeSchema = Joi.object({
  farm: Joi.object({
    farmId: Joi.string(),
    farmCode: Joi.string().allow(null),
    name: Joi.string(),
  }).required(),
  hero: Joi.object({
    onlineVets: Joi.number().integer().allow(null).required(),
    languages: Joi.array().items(CodeLabel).allow(null).required(),
    waitMinutes: Joi.number()
      .integer()
      .allow(null)
      .required()
      .description('Instant queue estimate in minutes (null when no vet is online)'),
    modes: Joi.array().items(ModeViewSchema).required(),
  }).required(),
  prescriptions: Joi.object({ activeCount: Joi.number().integer().required() }).required(),
  bookForLater: Joi.array().items(VetCardSchema).required(),
  recentConsult: Joi.object({
    consultationId: Joi.string().required(),
    consultNo: Joi.string().required().description('VC-26-0618'),
    status: Joi.string().required(),
    shedName: Joi.string().allow(null).required(),
    slot: Joi.object().allow(null).required(),
    rxNo: Joi.valid(null).required().description('Future (phase 5)'),
    summaryReady: Joi.boolean().required().description('Future (phase 5): false'),
  })
    .allow(null)
    .required()
    .description('The latest consult of this farm, or null'),
}).meta({ className: 'VetHome' });

export const VetDetailSchema = VetCardSchema.keys({
  about: Joi.string().allow(null).required(),
  experienceYears: Joi.number().integer().allow(null).required(),
  clinic: Joi.object({
    name: Joi.string().allow(null),
    address: Joi.string().allow(null),
  }).required(),
  reviewsPreview: Joi.array()
    .items(ReviewSchema)
    .max(5)
    .required()
    .description('The latest 5 public reviews'),
  certifications: Joi.array()
    .items(
      Joi.object({
        id: Joi.string(),
        title: Joi.string(),
        imageUrl: Joi.string().allow(null).description('5-minute signed URL'),
      }),
    )
    .required(),
  education: Joi.array()
    .items(
      Joi.object({
        id: Joi.string(),
        title: Joi.string(),
        specialities: Joi.array().items(CodeLabel),
      }),
    )
    .required(),
  bookableModes: Joi.array().items(ModeViewSchema).required(),
  isFavorite: Joi.boolean().required(),
}).meta({ className: 'VetDetail' });

export const SlotsSchema = Joi.object({
  vetId: Joi.string().required(),
  timeZone: Joi.string().valid('Asia/Kolkata').required(),
  from: Joi.string().required(),
  days: Joi.array()
    .items(
      Joi.object({
        date: Joi.string().required(),
        weekday: Joi.string().required(),
        slots: Joi.array()
          .items(
            Joi.object({
              start: Joi.string().isoDate().required(),
              end: Joi.string().isoDate().required(),
              time: Joi.string().required(),
              modes: Joi.array().items(Joi.string()).required(),
              available: Joi.boolean().required(),
            }),
          )
          .required(),
      }),
    )
    .required(),
}).meta({ className: 'VetSlots' });

export const OptionsViewSchema = Joi.object({
  languages: Joi.array().items(CodeLabel).required(),
  specialities: Joi.array().items(CodeLabel).required(),
  reviewTags: Joi.array().items(CodeLabel).required(),
  modes: Joi.array().items(ModeViewSchema).required(),
  defaultFee: Joi.string().required(),
  bookingHorizonDays: Joi.number().integer().required(),
}).meta({ className: 'VetOptions' });

const CARD = {
  vetId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9201',
  name: 'Dr. K. Srinivas',
  photoUrl: 'https://cdn.farmx.in/vets/srinivas.webp',
  degrees: ['BVSc', 'MVSc'],
  title: 'Poultry Specialist',
  registration: { council: 'APSVC', no: '4471' },
  verifiedUntilYear: 2028,
  badge: 'TOP_RATED',
  specialities: [
    { code: 'LAYERS', label: 'Layers' },
    { code: 'RESPIRATORY', label: 'Respiratory' },
    { code: 'POST_MORTEM', label: 'Post-mortem' },
  ],
  languages: [
    { code: 'EN', label: 'English' },
    { code: 'HI', label: 'Hindi' },
  ],
  rating: 4.8,
  reviewCount: 512,
  consultCount: 540,
  fee: '299.00',
  modes: ['VOICE', 'CHAT'],
  online: true,
  nextSlot: { start: '2026-10-02T05:00:00.000Z', time: '10:30', isToday: false },
};

const MODES = [
  { mode: 'VOICE', available: true, reason: null },
  { mode: 'CHAT', available: true, reason: null },
  { mode: 'VIDEO', available: false, reason: 'COMING_SOON' },
];

export const directoryDocs = {
  home: {
    tag,
    summary: 'FarmX Vet home (C-21a)',
    description:
      'Hero ("12 vets online · English / Hindi", modes — VIDEO is Future, VOICE needs a telephony vendor), the best-matching vets for this farm with their next slot and fee ("Book for later"). `waitMinutes` = instant queue estimate (null when nobody is online); `recentConsult` = the latest consult of this farm (its prescription / summary are phase 5); `prescriptions.activeCount` = prescriptions in force. Another farm answers 404.',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Home',
      data: HomeSchema,
      example: {
        success: true,
        data: {
          farm: {
            farmId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9001',
            farmCode: 'FX-WG-L-00418',
            name: 'Sri Lakshmi Poultry',
          },
          hero: {
            onlineVets: 12,
            languages: [{ code: 'EN', label: 'English' }],
            waitMinutes: null,
            modes: MODES,
          },
          prescriptions: { activeCount: 1 },
          bookForLater: [CARD],
          recentConsult: null,
        },
      },
    },
  },
  options: {
    tag,
    summary: 'Filter chips and booking options',
    description:
      'Active languages, specialities and review tags (codes + labels), consult modes and the default fee.',
    auth: AUTH_FARMER,
    success: {
      status: 200,
      description: 'Options',
      data: OptionsViewSchema,
      example: {
        success: true,
        data: {
          languages: [
            { code: 'EN', label: 'English' },
            { code: 'HI', label: 'Hindi' },
          ],
          specialities: [{ code: 'LAYERS', label: 'Layers' }],
          reviewTags: [],
          modes: MODES,
          defaultFee: '299.00',
          bookingHorizonDays: 14,
        },
      },
    },
  },
  list: {
    tag,
    summary: 'Find a vet (C-21b chips + Change Vet)',
    description:
      "Listed vets only (ACTIVE, verified and valid registration, linked account). Filters: `language`, `speciality` codes, `territory` (`FARM` = the farm's district chip, or a code), `mode`, name search. Best match for the farm first: serves the farm's territory, speciality matching the farm type, online now, rating, experience. Each card carries its next bookable slot.",
    auth: AUTH_FARMER,
    errors: [404, 422],
    success: {
      status: 200,
      description: 'Vets',
      data: VetCardSchema,
      paginated: true,
      example: { success: true, data: [CARD], meta: { nextCursor: null, limit: 20 } },
    },
  },
  detail: {
    tag,
    summary: 'Vet Details (C-21a)',
    description:
      'Card + about, experience, clinic, public certificates (5-minute signed image URLs) and education lines, the modes this vet can be booked for, and the favourite heart. `reviewsPreview` = the latest 5 public reviews. A vet that is not listed answers 404.',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Vet',
      data: VetDetailSchema,
      example: {
        success: true,
        data: {
          ...CARD,
          about: 'Layer flock health, respiratory disease prevention and post-mortem diagnostics.',
          experienceYears: 12,
          clinic: { name: 'Care Avian Medical Center', address: 'Denduluru Bypass, West Godavari' },
          reviewsPreview: [],
          certifications: [
            {
              id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9212',
              title: 'Medical certificate',
              imageUrl: 'https://signed.example/…',
            },
          ],
          education: [
            {
              id: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9211',
              title: 'MVSc',
              specialities: [{ code: 'LAYERS', label: 'Layers' }],
            },
          ],
          bookableModes: MODES.slice(0, 2),
          isFavorite: false,
        },
      },
    },
  },
  slots: {
    tag,
    summary: 'Choose date / Choose time (C-21a, C-21b)',
    description:
      'IST date strip from `from` (default today; within the booking window) for `days` days (default 7, max 14). Each slot has its IST `time` chip and `available` (false = too soon, outside the window, time off or taken). Optional `mode` keeps slots offering that mode.',
    auth: AUTH_FARMER,
    errors: [404, 422],
    success: {
      status: 200,
      description: 'Slots',
      data: SlotsSchema,
      example: {
        success: true,
        data: {
          vetId: CARD.vetId,
          timeZone: 'Asia/Kolkata',
          from: '2026-11-30',
          days: [
            {
              date: '2026-11-30',
              weekday: 'Mon',
              slots: [
                {
                  start: '2026-11-30T02:30:00.000Z',
                  end: '2026-11-30T03:00:00.000Z',
                  time: '08:00',
                  modes: ['VOICE', 'CHAT'],
                  available: true,
                },
                {
                  start: '2026-11-30T07:30:00.000Z',
                  end: '2026-11-30T08:00:00.000Z',
                  time: '13:00',
                  modes: ['VOICE', 'CHAT'],
                  available: false,
                },
              ],
            },
          ],
        },
      },
    },
  },
  addFavorite: {
    tag,
    summary: 'Favourite a vet (heart)',
    description: 'Idempotent.',
    auth: AUTH_FARMER,
    errors: [404],
    success: {
      status: 200,
      description: 'Favourite',
      data: Joi.object({ vetId: Joi.string(), isFavorite: Joi.boolean() }),
      example: { success: true, data: { vetId: CARD.vetId, isFavorite: true } },
    },
  },
  removeFavorite: {
    tag,
    summary: 'Un-favourite a vet',
    description: 'Idempotent.',
    auth: AUTH_FARMER,
    success: {
      status: 200,
      description: 'Removed',
      data: Joi.object({ vetId: Joi.string(), isFavorite: Joi.boolean() }),
      example: { success: true, data: { vetId: CARD.vetId, isFavorite: false } },
    },
  },
  favorites: {
    tag,
    summary: 'My favourite vets',
    description: 'Newest first; vets no longer listed are left out.',
    auth: AUTH_FARMER,
    success: {
      status: 200,
      description: 'Favourites',
      data: Joi.array().items(VetCardSchema),
      example: { success: true, data: [CARD] },
    },
  },
} satisfies Record<string, RouteDocs>;
