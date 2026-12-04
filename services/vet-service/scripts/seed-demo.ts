/**
 * Demo data for vet-service (idempotent). Usage, from services/vet-service:
 *   pnpm seed:demo --dry-run   (everything inside one transaction, then rolled back; no uploads)
 *   pnpm seed:demo             (uploads missing files, commits, then verifies rows + files)
 *
 * Links only to rows that already exist (farms + owner users, the Eluru warehouse, the published
 * products, the two staff users) and writes only vet-service tables (+ vet_doc_counters numbers).
 * Ids and media keys are derived from fixed names and a fixed BASE_DAY, so a re-run finds every
 * row and file already there and inserts / uploads nothing. Files go to Spaces in the
 * media-service layout: public `<folder>/<id>-t.webp` (+ `-t200` thumbnail) for vet photos,
 * private `<folder>/vet/…` (vet_document) and `<folder>/vet-clinical/…` (vet_clinical).
 *
 * Not seeded (they need data other services own): vet login users (vets keep userId null, so chat
 * has farmer messages + system cards only, and no call sessions), payments (paymentId null),
 * orders (dispenses are RELEASED cart holds; repeat cycles are SCHEDULED / SKIPPED).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLogger } from '@farmx/common/logger';
import { closeDatabase, getDatabase } from '@farmx/database/client';

import { RxSigner } from '../src/adapters/signing.js';
import { CHECKOUT_NS, uuidv5 } from '../src/adapters/uuid.js';
import { docNo } from '../src/features/consultations/consultations.rules.js';
import {
  computeQuantity,
  safeDates,
  signedPayloadOf,
  timesPerDayOf,
} from '../src/features/prescriptions/prescriptions.rules.js';
import { SETTINGS } from '../src/features/settings/settings.registry.js';

// shortcut: sharp + the S3 SDK are media-service dependencies, borrowed through its package.json;
// add them to vet-service if this script grows into anything more than a dev seed.
const mediaRequire = createRequire(
  fileURLToPath(new URL('../../media-service/package.json', import.meta.url)),
);
interface SharpChain {
  rotate(): SharpChain;
  resize(o: object): SharpChain;
  webp(o: object): SharpChain;
  toBuffer(): Promise<Buffer>;
}
const sharp = mediaRequire('sharp') as (input: Buffer, o?: object) => SharpChain;
const s3sdk = mediaRequire('@aws-sdk/client-s3') as {
  S3Client: new (o: object) => { send(c: unknown): Promise<{ ContentLength?: number }> };
  PutObjectCommand: new (o: object) => unknown;
  HeadObjectCommand: new (o: object) => unknown;
};

const DRY = process.argv.includes('--dry-run');
const env = (k: string): string => {
  const v = process.env[k];
  if (v === undefined || v === '') throw new Error(`${k} is not set`);
  return v;
};

// ── time + ids ──

/** Everything is placed relative to this IST day, so re-runs build identical rows. */
const BASE_DAY = '2026-12-04';
const DAY = 86_400_000;
const BASE_MS = Date.parse(`${BASE_DAY}T00:00:00+05:30`);
/** IST wall time on BASE_DAY + d. */
const at = (d: number, hhmm = '10:00'): Date => {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return new Date(BASE_MS + d * DAY + (h * 60 + m) * 60_000);
};
const plus = (t: Date, min: number) => new Date(t.getTime() + min * 60_000);
/** @db.Date value (UTC midnight) and its YYYY-MM-DD for BASE_DAY + d. */
const date = (d: number) => new Date(Date.parse(`${BASE_DAY}T00:00:00Z`) + d * DAY);
const ymd = (d: number) => date(d).toISOString().slice(0, 10);

/** Deterministic UUIDv7-shaped id: the timestamp of `t`, the rest from a hash of `key`. */
const sid = (key: string, t: Date = new Date(BASE_MS)): string => {
  const h = createHash('sha256').update(`farmx-vet-seed:${key}`).digest('hex');
  const ts = t.getTime().toString(16).padStart(12, '0');
  const variant = (8 + (parseInt(h.charAt(3), 16) & 3)).toString(16);
  return `${ts.slice(0, 8)}-${ts.slice(8)}-7${h.slice(0, 3)}-${variant}${h.slice(4, 7)}-${h.slice(7, 19)}`;
};
/** 0..1, deterministic. */
const jitter = (key: string) =>
  parseInt(createHash('sha256').update(key).digest('hex').slice(0, 8), 16) / 0xffffffff;
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── existing rows we link to (resolved by business key, never hard-coded ids) ──

const FARMS = {
  F1: 'FX-WG-R-00023', // FarmX Test Farm (+919876543210)
  F2: 'FX-WG-B-00001', // QA Test Poultry Farm
  F3: 'FX-WG-B-00002', // QA Journey Poultry
  F4: 'FX-WG-R-00022', // Ramesh Kumar
  F5: 'FX-WG-R-00025', // Device Test Farmer
  F6: 'FX-EG-R-00001', // Srinivas Rao
  F7: 'FX-KR-R-00001', // Padma Reddy
} as const;
type FarmKey = keyof typeof FARMS;
const WAREHOUSE_CODE = 'WH-ELR-IT';
const STAFF_EMAILS = { admin: 'admin@farmx.com', approver: 'approver@farmx.local' };
/** Applicants are customer accounts that own no seeded farm. */
const APPLICANT_PHONES = { A1: '+918349638291', A2: '+918435837006', A3: '+918764664666' };
const VARIANTS = {
  ENRO: ['Enrofloxacin 10% Oral Solution', '1 L'],
  LIVER: ['Liver Tonic Oral', '500 ml'],
  LASOTA: ['ND Lasota Vaccine', '1000 doses'],
  AD3E: ['Vitamin AD3E Premix', '1 kg'],
} as const;
type VariantKey = keyof typeof VARIANTS;

// ── vets ──

interface Look {
  skin: string;
  hair: string;
  style: 'short' | 'long' | 'bun' | 'bald';
  glasses?: boolean;
  moustache?: boolean;
  bg: [string, string];
  shirt: string;
  tie?: string;
}
interface VetDef {
  key: string;
  warehouse: boolean;
  name: string;
  degrees: string[];
  title: string;
  about: string;
  specialities: string[];
  languages: string[];
  territories: string[];
  serviceTypes: ('PANEL' | 'FIELD')[];
  modes: ('VOICE' | 'CHAT')[];
  clinic?: [string, string];
  since: number;
  regNo: string;
  validTill: string;
  verified: boolean;
  fee: string;
  university: string;
  look: Look;
  /** [weekdays 1=Mon…7=Sun, 'HH:MM', 'HH:MM', slot minutes, modes]. */
  rules: [number[], string, string, number, ('VOICE' | 'CHAT')[]][];
}
const COUNCIL = 'Andhra Pradesh State Veterinary Council';
const MON_SAT = [1, 2, 3, 4, 5, 6];
const VETS: VetDef[] = [
  {
    key: 'V1',
    warehouse: true,
    name: 'Dr. Srinivasa Rao Kakarla',
    degrees: ['BVSc & AH', 'MVSc (Poultry Sci)'],
    title: 'Senior Poultry Consultant',
    about:
      'Seventeen years with commercial layer and broiler farms across the Godavari belt. Focus on respiratory disease, vaccination schedules and farm biosecurity audits.',
    specialities: ['LAYERS', 'RESPIRATORY', 'BIOSECURITY'],
    languages: ['EN', 'HI'],
    territories: ['WG', 'EG'],
    serviceTypes: ['PANEL', 'FIELD'],
    modes: ['VOICE', 'CHAT'],
    since: 2009,
    regNo: 'APSVC/2009/1147',
    validTill: '2029-03-31',
    verified: true,
    fee: '299.00',
    university: 'Bachelor of Veterinary Science & Animal Husbandry, 2008',
    look: {
      skin: '#8d5a3b',
      hair: '#1b1b1b',
      style: 'short',
      moustache: true,
      glasses: true,
      bg: ['#dcecf7', '#b9d7ee'],
      shirt: '#5c8fd6',
      tie: '#24467a',
    },
    rules: [
      [MON_SAT, '10:00', '13:00', 20, ['VOICE', 'CHAT']],
      [MON_SAT, '15:00', '18:00', 20, ['VOICE', 'CHAT']],
    ],
  },
  {
    key: 'V2',
    warehouse: true,
    name: 'Dr. Lakshmi Prasanna Gorantla',
    degrees: ['BVSc & AH', 'MVSc (Vet Pathology)'],
    title: 'Poultry Pathologist',
    about:
      'Veterinary pathologist handling post-mortem diagnosis for broiler integrators. Helps farmers read lab reports and act fast on sudden mortality.',
    specialities: ['POST_MORTEM', 'BROILER_HEALTH'],
    languages: ['EN', 'HI'],
    territories: ['WG'],
    serviceTypes: ['PANEL'],
    modes: ['VOICE', 'CHAT'],
    since: 2013,
    regNo: 'APSVC/2013/2381',
    validTill: '2028-09-30',
    verified: true,
    fee: '349.00',
    university: 'Master of Veterinary Science (Veterinary Pathology), 2015',
    look: {
      skin: '#a46a45',
      hair: '#141010',
      style: 'bun',
      bg: ['#f6e3ea', '#ecc4d3'],
      shirt: '#b0487a',
    },
    rules: [
      [MON_SAT, '10:00', '13:00', 20, ['VOICE', 'CHAT']],
      [[2, 4], '15:00', '17:00', 20, ['VOICE', 'CHAT']],
    ],
  },
  {
    key: 'V3',
    warehouse: true,
    name: 'Dr. Venkata Ramana Murthy Pinnamaneni',
    degrees: ['BVSc & AH'],
    title: 'Broiler Health Officer',
    about:
      'Works with broiler growers on brooding, vaccination by drinking water and summer heat management. Practical, farm-floor advice.',
    specialities: ['BROILER_HEALTH', 'NUTRITION'],
    languages: ['EN', 'HI'],
    territories: ['WG', 'KR'],
    serviceTypes: ['PANEL', 'FIELD'],
    modes: ['VOICE'],
    since: 2016,
    regNo: 'APSVC/2016/3054',
    validTill: '2027-12-31',
    verified: true,
    fee: '249.00',
    university: 'Bachelor of Veterinary Science & Animal Husbandry, 2015',
    look: {
      skin: '#7a4a2e',
      hair: '#222222',
      style: 'short',
      moustache: true,
      bg: ['#e4f2e1', '#c3e1bd'],
      shirt: '#4f8a4b',
      tie: '#2c4f2a',
    },
    rules: [[[1, 2, 3, 4, 5], '09:00', '12:00', 20, ['VOICE']]],
  },
  {
    key: 'V4',
    warehouse: false,
    name: 'Dr. Anil Kumar Reddy Bommareddy',
    degrees: ['BVSc & AH', 'MVSc (Vet Medicine)'],
    title: 'Hatchery & Breeder Consultant',
    about:
      'Runs a poultry clinic in Tanuku. Twenty years with breeder farms and hatcheries: chick quality, hatchability and breeder vaccination.',
    specialities: ['HATCHERY', 'BREEDERS'],
    languages: ['EN', 'HI'],
    territories: ['WG'],
    serviceTypes: ['PANEL', 'FIELD'],
    modes: ['VOICE', 'CHAT'],
    clinic: [
      'Sri Sai Poultry Clinic',
      'Main Road, near RTC Bus Stand, Tanuku, West Godavari 534211',
    ],
    since: 2006,
    regNo: 'APSVC/2006/0874',
    validTill: '2028-03-31',
    verified: true,
    fee: '399.00',
    university: 'Master of Veterinary Science (Veterinary Medicine), 2008',
    look: {
      skin: '#966043',
      hair: '#5d5d5d',
      style: 'short',
      glasses: true,
      bg: ['#efe7da', '#dccbb0'],
      shirt: '#8a6d3b',
      tie: '#4b3a1d',
    },
    rules: [
      [MON_SAT, '11:00', '13:00', 30, ['VOICE', 'CHAT']],
      [MON_SAT, '15:00', '19:00', 30, ['VOICE', 'CHAT']],
    ],
  },
  {
    key: 'V5',
    warehouse: false,
    name: 'Dr. Sravani Chowdary Ravuri',
    degrees: ['BVSc & AH'],
    title: 'Backyard & Small-Flock Vet',
    about:
      'Helps backyard and small commercial farmers with country birds, Vanaraja and Kadaknath flocks: deworming, vaccination and low-cost treatment.',
    specialities: ['BACKYARD', 'NUTRITION'],
    languages: ['EN', 'HI'],
    territories: ['WG', 'EG', 'KR'],
    serviceTypes: ['PANEL'],
    modes: ['VOICE', 'CHAT'],
    clinic: ['Pashu Seva Veterinary Clinic', 'Gandhi Bazar, Nuzvid, Eluru district 521201'],
    since: 2019,
    regNo: 'APSVC/2019/4412',
    validTill: '2029-06-30',
    verified: true,
    fee: '199.00',
    university: 'Bachelor of Veterinary Science & Animal Husbandry, 2018',
    look: {
      skin: '#b27b56',
      hair: '#1a1212',
      style: 'long',
      bg: ['#fdf0dc', '#f6d7a8'],
      shirt: '#d9822b',
    },
    rules: [
      [[1, 2, 3, 4, 5, 6, 7], '08:00', '12:00', 20, ['VOICE', 'CHAT']],
      [[1, 2, 3, 4, 5, 6, 7], '16:00', '19:00', 20, ['VOICE', 'CHAT']],
    ],
  },
  {
    key: 'V6',
    warehouse: false,
    name: 'Dr. Mohammed Irfan Shaik',
    degrees: ['BVSc & AH', 'MVSc (Microbiology)'],
    title: 'Layer Health Specialist',
    about:
      'Microbiologist turned field vet for cage layer farms around Rajahmundry. Egg drop, respiratory outbreaks and vaccine failure investigations.',
    specialities: ['LAYERS', 'RESPIRATORY', 'BIOSECURITY'],
    languages: ['EN', 'HI'],
    territories: ['EG', 'WG'],
    serviceTypes: ['PANEL', 'FIELD'],
    modes: ['CHAT', 'VOICE'],
    clinic: ['Irfan Poultry Diagnostics', 'Danavaipeta, Rajahmundry, East Godavari 533103'],
    since: 2011,
    regNo: 'APSVC/2011/1936',
    validTill: '2028-12-31',
    verified: true,
    fee: '349.00',
    university: 'Master of Veterinary Science (Veterinary Microbiology), 2013',
    look: {
      skin: '#9a6440',
      hair: '#121212',
      style: 'short',
      moustache: true,
      bg: ['#e2e9f9', '#c2cff0'],
      shirt: '#3d5a99',
      tie: '#1d2e55',
    },
    rules: [[MON_SAT, '15:00', '19:00', 30, ['CHAT', 'VOICE']]],
  },
  {
    key: 'V7',
    warehouse: false,
    name: 'Dr. Praveen Kumar Nallamothu',
    degrees: ['BVSc & AH', 'PhD (Poultry Science)'],
    title: 'Poultry Nutrition Expert',
    about:
      'PhD in poultry science with 23 years in layer and breeder nutrition. Feed formulation, liver health and production plateaus.',
    specialities: ['LAYERS', 'BREEDERS', 'NUTRITION'],
    languages: ['EN', 'HI'],
    territories: ['WG', 'KR'],
    serviceTypes: ['PANEL'],
    modes: ['VOICE', 'CHAT'],
    clinic: ['Nallamothu Poultry Consultancy', 'Ring Road, Vijayawada 520008'],
    since: 2003,
    regNo: 'APSVC/2003/0521',
    validTill: '2027-09-30',
    verified: true,
    fee: '499.00',
    university: 'Doctor of Philosophy (Poultry Science), 2009',
    look: {
      skin: '#87573a',
      hair: '#9e9e9e',
      style: 'bald',
      glasses: true,
      moustache: true,
      bg: ['#ece4f5', '#d3c3ea'],
      shirt: '#6b4fa0',
      tie: '#3b2a5c',
    },
    rules: [[MON_SAT, '10:00', '13:00', 30, ['VOICE']]],
  },
  {
    key: 'V8',
    warehouse: false,
    name: 'Dr. Divya Teja Achanta',
    degrees: ['BVSc & AH'],
    title: 'Veterinary Officer',
    about:
      'Recent graduate working with broiler and backyard farmers in the evenings. Registration renewal under verification.',
    specialities: ['BROILER_HEALTH', 'BACKYARD'],
    languages: ['EN', 'HI'],
    territories: ['WG'],
    serviceTypes: ['PANEL'],
    modes: ['CHAT', 'VOICE'],
    since: 2021,
    regNo: 'APSVC/2021/5207',
    validTill: '2031-03-31',
    verified: false,
    fee: '249.00',
    university: 'Bachelor of Veterinary Science & Animal Husbandry, 2021',
    look: {
      skin: '#a8714c',
      hair: '#1c1414',
      style: 'long',
      glasses: true,
      bg: ['#e0f4f3', '#b5e3df'],
      shirt: '#2b8f87',
    },
    rules: [[[1, 2, 3, 4, 5], '17:00', '20:00', 20, ['CHAT']]],
  },
];

// ── applications (freelance vets applying through the app) ──

const APPLICATIONS = [
  {
    key: 'A1',
    status: 'SUBMITTED',
    name: 'Dr. Rohit Sharma',
    email: 'rohit.sharma.vet@example.com',
    degrees: ['BVSc & AH'],
    about:
      'Field vet with two years at a broiler integration company; now independent near Bhimavaram.',
    specialities: ['BROILER_HEALTH'],
    territories: ['WG'],
    since: 2022,
    council: 'Veterinary Council of India',
    regNo: 'VCI/2022/30871',
    validTill: '2027-06-30',
    created: at(-1, '20:40'),
  },
  {
    key: 'A2',
    status: 'SUBMITTED',
    name: 'Dr. Naga Sai Teja Vemula',
    email: null,
    degrees: ['BVSc & AH'],
    about:
      'Backyard poultry and goat practice in Nuzvid mandal; available evenings for chat consults.',
    specialities: ['BACKYARD'],
    territories: ['KR'],
    since: 2023,
    council: COUNCIL,
    regNo: 'APSVC/2023/5880',
    validTill: '2028-03-31',
    created: at(0, '07:55'),
  },
  {
    key: 'A3',
    status: 'REJECTED',
    name: 'Dr. Harish Babu Kolli',
    email: 'harish.kolli@example.com',
    degrees: ['BVSc & AH', 'MVSc (Poultry Sci)'],
    about: 'Poultry consultant for layer farms around Tanuku.',
    specialities: ['LAYERS'],
    territories: ['WG'],
    since: 2014,
    council: COUNCIL,
    regNo: 'APSVC/2014/2702',
    validTill: '2026-03-31',
    created: at(-6, '14:10'),
  },
] as const;

// ── sheds + flocks ──

type Adj = [
  d: number,
  type: 'MORTALITY' | 'CULL' | 'SALE' | 'CORRECTION',
  delta: number,
  reason?: string,
];
interface FlockDef {
  key: string;
  farm: FarmKey;
  shed: string;
  birdType: 'LAYER' | 'BROILER';
  breed: string;
  placed: number;
  age0: number;
  initial: number;
  adj: Adj[];
  weight?: [kg: string, d: number];
  /** Hen-day egg rate for a day, or none. */
  eggRate?: (d: number) => number;
  sold?: number;
}
const SHEDS = [
  { key: 'S1a', farm: 'F1', name: 'Shed 1 - Broilers', housing: 'DEEP_LITTER', capacity: 1500 },
  { key: 'S1b', farm: 'F1', name: 'Shed 2 - Layers', housing: 'CAGE', capacity: 1000 },
  { key: 'S2a', farm: 'F2', name: 'Shed A', housing: 'DEEP_LITTER', capacity: 3000 },
  { key: 'S2b', farm: 'F2', name: 'Shed B', housing: 'DEEP_LITTER', capacity: 2500 },
  {
    key: 'S2c',
    farm: 'F2',
    name: 'Shed C (roof repair)',
    housing: 'DEEP_LITTER',
    capacity: 2000,
    status: 'INACTIVE',
  },
  { key: 'S3a', farm: 'F3', name: 'Main Shed', housing: 'DEEP_LITTER', capacity: 3000 },
  { key: 'S4a', farm: 'F4', name: 'Backyard Pen', housing: 'OTHER', capacity: 600 },
  { key: 'S5a', farm: 'F5', name: 'Layer Shed 1', housing: 'CAGE', capacity: 1200 },
  { key: 'S6a', farm: 'F6', name: 'Country Bird Coop', housing: 'OTHER', capacity: 60 },
  { key: 'S7a', farm: 'F7', name: 'Backyard Coop', housing: 'OTHER', capacity: 50 },
] as const;
const m = (pairs: [number, number][]): Adj[] => pairs.map(([d, n]) => [d, 'MORTALITY', -n]);
const FLOCKS: FlockDef[] = [
  {
    key: 'FL1a',
    farm: 'F1',
    shed: 'S1a',
    birdType: 'BROILER',
    breed: 'Cobb 430Y',
    placed: -26,
    age0: 0,
    initial: 1250,
    adj: [
      ...m([
        [-24, 6],
        [-20, 4],
        [-15, 3],
        [-9, 5],
        [-5, 5],
        [-2, 3],
      ]),
      [-8, 'CULL', -4, 'Leg weakness, culled'],
    ],
    weight: ['1.320', -1],
  },
  {
    key: 'FL1b',
    farm: 'F1',
    shed: 'S1b',
    birdType: 'LAYER',
    breed: 'BV-300',
    placed: -170,
    age0: 112,
    initial: 880,
    adj: [
      ...m([
        [-150, 3],
        [-120, 2],
        [-60, 4],
        [-30, 3],
        [-13, 2],
        [-10, 5],
        [-6, 4],
        [-3, 2],
      ]),
      [-12, 'CORRECTION', 2, 'Two birds were counted twice in the entry two days earlier'],
    ],
    eggRate: (d) => (d < -7 ? 0.88 : d < -2 ? 0.74 + (d + 7) * 0.008 : 0.8),
  },
  {
    key: 'FL2old',
    farm: 'F2',
    shed: 'S2a',
    birdType: 'BROILER',
    breed: 'Cobb 430Y',
    placed: -90,
    age0: 0,
    initial: 2650,
    adj: [
      ...m([
        [-88, 14],
        [-84, 9],
        [-78, 6],
        [-70, 11],
        [-62, 15],
        [-55, 9],
      ]),
      [-50, 'SALE', -2586, 'Sold to trader at 2.4 kg average'],
    ],
    sold: -50,
  },
  {
    key: 'FL2a',
    farm: 'F2',
    shed: 'S2a',
    birdType: 'BROILER',
    breed: 'Cobb 430Y',
    placed: -30,
    age0: 0,
    initial: 2700,
    adj: m([
      [-28, 9],
      [-25, 6],
      [-20, 5],
      [-14, 4],
      [-11, 7],
      [-10, 11],
      [-9, 9],
      [-7, 5],
      [-5, 4],
      [-2, 4],
    ]),
    weight: ['1.780', -2],
  },
  {
    key: 'FL2b',
    farm: 'F2',
    shed: 'S2b',
    birdType: 'BROILER',
    breed: 'Ross 308',
    placed: -25,
    age0: 0,
    initial: 2300,
    adj: m([
      [-23, 8],
      [-18, 5],
      [-12, 6],
      [-7, 7],
      [-3, 6],
      [-2, 38],
      [-1, 45],
    ]),
    weight: ['1.240', -3],
  },
  {
    key: 'FL3a',
    farm: 'F3',
    shed: 'S3a',
    birdType: 'BROILER',
    breed: 'Vencobb 400',
    placed: -21,
    age0: 0,
    initial: 2900,
    adj: m([
      [-20, 11],
      [-17, 8],
      [-13, 6],
      [-9, 7],
      [-6, 5],
      [-3, 9],
      [-1, 6],
    ]),
    weight: ['1.050', -3],
  },
  {
    key: 'FL4a',
    farm: 'F4',
    shed: 'S4a',
    birdType: 'LAYER',
    breed: 'Rajasri',
    placed: -140,
    age0: 42,
    initial: 450,
    adj: m([
      [-120, 3],
      [-90, 2],
      [-45, 3],
      [-10, 2],
      [-4, 3],
      [-2, 1],
    ]),
    eggRate: () => 0.46,
  },
  {
    key: 'FL5a',
    farm: 'F5',
    shed: 'S5a',
    birdType: 'LAYER',
    breed: 'BV-380',
    placed: -200,
    age0: 112,
    initial: 1200,
    adj: m([
      [-180, 4],
      [-150, 3],
      [-110, 5],
      [-75, 4],
      [-40, 3],
      [-20, 5],
      [-14, 4],
      [-5, 3],
    ]),
    eggRate: () => 0.92,
  },
  {
    key: 'FL6a',
    farm: 'F6',
    shed: 'S6a',
    birdType: 'LAYER',
    breed: 'Kadaknath',
    placed: -120,
    age0: 30,
    initial: 45,
    adj: m([
      [-60, 1],
      [-20, 1],
      [-1, 2],
    ]),
    eggRate: () => 0.32,
  },
  {
    key: 'FL7a',
    farm: 'F7',
    shed: 'S7a',
    birdType: 'LAYER',
    breed: 'Vanaraja',
    placed: -90,
    age0: 28,
    initial: 40,
    adj: m([
      [-40, 1],
      [-8, 1],
    ]),
    eggRate: () => 0.38,
  },
];
const flockDef = (k: string) => FLOCKS.find((f) => f.key === k) ?? fail(`flock ${k}`);
const countAt = (f: FlockDef, d: number) =>
  f.initial + f.adj.filter((a) => a[0] <= d).reduce((s, a) => s + a[2], 0);
const ageAt = (f: FlockDef, d: number) => f.age0 + (d - f.placed);

// ── clinical photos (Wikimedia Commons, free licences) → vet_clinical ──

const PHOTOS = {
  P1: ['Broiler house.jpg', 'Public domain'],
  P2: ['A sick standing chicken.jpg', 'CC BY-SA 4.0'],
  P3: ['Caged layers.jpg', 'CC0'],
  P4: ['Layer House.JPG', 'CC BY-SA 4.0'],
  P5: ['Ploketes volantes cok parintrece.jpg', 'CC BY-SA 4.0'],
  P6: ['Florida chicken house.jpg', 'Public domain'],
  P7: ['Gumboro1.jpg', 'Public domain'],
  P8: ['Boursite 2 boûsses.jpg', 'CC BY-SA 3.0'],
  P9: ['Chicken droppings.jpg', 'CC BY-SA 4.0'],
  P10: ['Bird suffering Newcastle Disease.jpg', 'CC BY-SA 3.0'],
  P11: ['Newcastle disease in poultry.jpeg', 'CC BY-SA 4.0'],
  P12: ['Hydropericardium.jpg', 'CC BY 4.0'],
} as const;
type PhotoKey = keyof typeof PHOTOS;

// ── consultations ──

interface ConsultDef {
  key: string;
  farm: FarmKey;
  flock: string;
  vet: string;
  type: 'SCHEDULED' | 'INSTANT';
  mode: 'VOICE' | 'CHAT';
  status: 'COMPLETED' | 'BOOKED' | 'CANCELLED_BY_FARMER';
  created: Date;
  /** Scheduled: slot start; instant: assigned time. */
  slot: Date;
  minutes: number;
  observation: string;
  photos: PhotoKey[];
  reminder?: boolean;
  consent?: boolean;
  note?: {
    history: string;
    observations: string;
    diagnosis: string;
    differentials: string[];
    advice: string;
  };
  review?: [rating: number, tags: string[], comment?: string, d?: number];
}
const CONSULTS: ConsultDef[] = [
  {
    key: 'C5',
    farm: 'F5',
    flock: 'FL5a',
    vet: 'V7',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'COMPLETED',
    created: at(-14, '19:05'),
    slot: at(-13, '10:30'),
    minutes: 30,
    photos: [],
    consent: true,
    observation:
      'Feed intake down by about 8% this week. Some hens have pale combs. Egg production steady at 90%.',
    note: {
      history:
        'BV-380 layers, 39 weeks, cage system. Feed intake fell from 115 g to 106 g per bird over 6 days. No change in feed supplier.',
      observations:
        'Pale, shrunken combs in about 5% of hens; a few overweight birds; no respiratory signs; droppings normal.',
      diagnosis: 'Hepatic stress (fatty liver risk) with reduced feed intake',
      differentials: ['Red mite infestation', 'Mycotoxins in feed'],
      advice:
        'Liver tonic and AD3E premix for 7 days. Check cages at night for red mites. Send a feed sample for aflatoxin testing. Review in two weeks.',
    },
    review: [
      5,
      ['ACCURATE_DIAGNOSIS', 'KNOWLEDGEABLE'],
      'Explained feed and liver care in detail. Hens are eating well again.',
      -10,
    ],
  },
  {
    key: 'C1',
    farm: 'F2',
    flock: 'FL2a',
    vet: 'V1',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'COMPLETED',
    created: at(-10, '19:42'),
    slot: at(-9, '11:00'),
    minutes: 20,
    photos: ['P1', 'P2'],
    consent: true,
    observation:
      'Birds in Shed A (day 21) have nasal discharge and rattling sounds since 2 days. Mortality went from 4 to 11 yesterday. Feed intake down.',
    note: {
      history:
        'Cobb 430Y broilers, day 21, 2,650 birds on deep litter. Lasota at day 7 and day 14. Litter wet near drinkers after rain.',
      observations:
        'Rales and gasping in about 10% of birds, swollen eyes in a few; strong ammonia smell reported. Photos show huddling birds and a dull, standing bird.',
      diagnosis: 'CRD complicated with E. coli (CCRD)',
      differentials: ['Infectious bronchitis', 'Newcastle disease (mild)', 'Ammonia irritation'],
      advice:
        'Enrofloxacin in drinking water for 5 days, then liver tonic for 3 days. Replace wet litter, open curtains for 2 hours at noon. Send 3 fresh dead birds for antibiotic sensitivity.',
    },
    review: [
      5,
      ['CLEAR_ADVICE', 'QUICK_RESPONSE'],
      'Doctor explained the water medication clearly. Mortality came down from day 3.',
      -6,
    ],
  },
  {
    key: 'C2',
    farm: 'F1',
    flock: 'FL1b',
    vet: 'V6',
    type: 'SCHEDULED',
    mode: 'CHAT',
    status: 'COMPLETED',
    created: at(-7, '20:05'),
    slot: at(-6, '16:00'),
    minutes: 30,
    photos: ['P3'],
    consent: true,
    observation:
      'Egg production dropped from 88% to 74% in 4 days. Some eggs have thin, wrinkled shells and watery whites. Mild sneezing in a few birds.',
    note: {
      history:
        'BV-300 layers, 40 weeks, cages. IB vaccinated at 4 and 16 weeks. Drop started 4 days ago, feed and water normal.',
      observations:
        'Wrinkled and thin-shelled eggs, watery albumen, mild sneezing in a few birds, no mortality spike.',
      diagnosis: 'Infectious bronchitis (suspected) - drop in egg production',
      differentials: [
        'Egg drop syndrome (EDS-76)',
        'Newcastle disease (mild)',
        'Calcium or vitamin D3 deficiency',
      ],
      advice:
        'AD3E premix in feed for 7 days and liver tonic in water for 5 days. Keep shell grit available. Send blood samples for ND and IB titres.',
    },
    review: [
      4,
      ['KNOWLEDGEABLE'],
      'Good advice on the premix. Production is slowly coming back.',
      -3,
    ],
  },
  {
    key: 'C8',
    farm: 'F7',
    flock: 'FL7a',
    vet: 'V4',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'CANCELLED_BY_FARMER',
    created: at(-5, '09:00'),
    slot: at(-4, '11:00'),
    minutes: 30,
    photos: [],
    observation: 'Two hens not laying and sitting in a corner.',
  },
  {
    key: 'C3',
    farm: 'F4',
    flock: 'FL4a',
    vet: 'V5',
    type: 'INSTANT',
    mode: 'VOICE',
    status: 'COMPLETED',
    created: at(-4, '08:12'),
    slot: at(-4, '08:19'),
    minutes: 20,
    photos: ['P5'],
    observation:
      'Wart-like scabs on combs and wattles of 12 to 15 birds. A few birds are not eating.',
    note: {
      history:
        'Rajasri backyard layers, about 20 weeks old. Not vaccinated for fowl pox. Mosquitoes around the pen after rains.',
      observations:
        'Dry brown scabs on comb, wattles and eyelids in the photo; birds alert; no breathing trouble reported.',
      diagnosis: 'Fowl pox (dry / cutaneous form)',
      differentials: ['Wet pox (diphtheritic form)', 'Pecking injuries'],
      advice:
        'Separate affected birds. Apply povidone iodine on scabs twice daily. Vaccinate the healthy birds against fowl pox (wing web). Clear stagnant water to cut mosquitoes.',
    },
    review: [
      5,
      ['QUICK_RESPONSE', 'PATIENT_LISTENER'],
      'Got a doctor within 6 minutes. Very helpful.',
      -4,
    ],
  },
  {
    key: 'C4',
    farm: 'F3',
    flock: 'FL3a',
    vet: 'V3',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'COMPLETED',
    created: at(-4, '21:00'),
    slot: at(-3, '10:00'),
    minutes: 20,
    photos: [],
    observation:
      'Day 18 broilers. Want advice on the Lasota booster, and some birds pant in the afternoon heat.',
    note: {
      history:
        'Vencobb 400 broilers, day 18, 2,860 birds. Lasota at day 7. Afternoon shed temperature 33 °C.',
      observations:
        'Panting between 1 and 4 pm, otherwise active; droppings normal; weight 1.05 kg on day 18.',
      diagnosis: 'Newcastle disease booster (Lasota) due; mild heat stress',
      differentials: [],
      advice:
        'Lasota booster in drinking water tomorrow morning. Liver tonic for 3 days. Run foggers at noon and keep cool water in drinkers.',
    },
    review: [4, ['CLEAR_ADVICE'], undefined, -2],
  },
  {
    key: 'C6',
    farm: 'F2',
    flock: 'FL2b',
    vet: 'V2',
    type: 'INSTANT',
    mode: 'CHAT',
    status: 'COMPLETED',
    created: at(-2, '12:05'),
    slot: at(-2, '12:11'),
    minutes: 20,
    photos: ['P7', 'P8'],
    consent: true,
    observation:
      'Sudden deaths in Shed B: 38 birds today. Birds huddling, whitish watery droppings, ruffled feathers. Day 23.',
    note: {
      history:
        'Ross 308 broilers, day 23, 2,250 birds. IBD intermediate vaccine at day 14. Deaths jumped from 6 to 38 in one day.',
      observations:
        'Photos of opened birds show swollen, haemorrhagic bursa and muscle haemorrhages; whitish watery droppings; depression.',
      diagnosis: 'Infectious bursal disease (Gumboro) - suspected acute outbreak',
      differentials: ['Coccidiosis', 'Newcastle disease', 'Mycotoxicosis'],
      advice:
        'Supportive care only: liver tonic and AD3E premix, electrolytes, fresh litter. No live vaccine now. Send 5 fresh dead birds for post-mortem and IBD ELISA. Strict footbath and visitor control.',
    },
  },
  {
    key: 'C7',
    farm: 'F6',
    flock: 'FL6a',
    vet: 'V5',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'COMPLETED',
    created: at(-2, '20:10'),
    slot: at(-1, '17:00'),
    minutes: 20,
    photos: ['P10', 'P11'],
    observation: 'Two desi birds died. Three birds have twisted necks and green droppings.',
    note: {
      history:
        'Kadaknath backyard flock of 43, about 21 weeks old, never vaccinated. Neighbour lost birds last week.',
      observations:
        'Twisted neck (torticollis), drooping wings and greenish droppings in the photos.',
      diagnosis: 'Ranikhet / Newcastle disease (suspected) in an unvaccinated backyard flock',
      differentials: ['Avian encephalomyelitis', 'Vitamin E deficiency'],
      advice:
        'Separate sick birds, bury dead birds deep with lime. Report to the local government veterinary dispensary and vaccinate healthy birds there. Do not sell or move birds for 3 weeks.',
    },
    review: [
      3,
      ['PATIENT_LISTENER'],
      'Advice was okay but I wanted medicine for the sick birds.',
      0,
    ],
  },
  {
    key: 'C12',
    farm: 'F5',
    flock: 'FL5a',
    vet: 'V7',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'BOOKED',
    created: at(-1, '18:20'),
    slot: at(3, '10:30'),
    minutes: 30,
    photos: [],
    reminder: true,
    observation: 'Two-week review after the liver tonic course, as advised.',
  },
  {
    key: 'C13',
    farm: 'F3',
    flock: 'FL3a',
    vet: 'V2',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'BOOKED',
    created: at(0, '08:40'),
    slot: at(5, '12:00'),
    minutes: 20,
    photos: [],
    observation: 'Post-vaccination review and weight check before sale.',
  },
  {
    key: 'C10',
    farm: 'F1',
    flock: 'FL1a',
    vet: 'V1',
    type: 'SCHEDULED',
    mode: 'VOICE',
    status: 'BOOKED',
    created: at(0, '09:15'),
    slot: at(1, '11:00'),
    minutes: 20,
    photos: ['P6'],
    reminder: true,
    observation:
      'Day 27 broilers: a few birds with swollen eyes and slight wheezing. Want a check before the weekend.',
  },
  {
    key: 'C11',
    farm: 'F2',
    flock: 'FL2a',
    vet: 'V4',
    type: 'SCHEDULED',
    mode: 'CHAT',
    status: 'BOOKED',
    created: at(0, '10:02'),
    slot: at(3, '15:30'),
    minutes: 30,
    photos: [],
    observation: 'Planning the next batch: need advice on chick quality and brooding temperature.',
  },
];
const consultDef = (k: string) => CONSULTS.find((c) => c.key === k) ?? fail(`consult ${k}`);

// ── prescriptions ──

interface RxLine {
  v: VariantKey;
  doseUnit: 'ML_PER_L_WATER' | 'G_PER_KG_FEED' | 'DOSE_PER_BIRD';
  dose: number;
  route: 'WATER' | 'FEED';
  frequency: 'DAILY' | 'ONCE';
  days: number;
  water?: number;
  feed?: number;
  egg: number;
  meat: number;
  override?: [qty: number, reason: string];
  instructions: string;
}
interface RxDef {
  key: string;
  consult: string;
  diagnosis: string;
  notes: string;
  validDays: number;
  lines: RxLine[];
  repeat?: { everyDays: number; totalCycles: number };
  expired?: boolean;
}
const RXS: RxDef[] = [
  {
    key: 'R4',
    consult: 'C5',
    diagnosis: 'Hepatic stress (fatty liver risk) - reduced feed intake',
    validDays: 7,
    expired: true,
    notes: 'Check for red mites at night. Send a feed sample for aflatoxin.',
    lines: [
      {
        v: 'LIVER',
        doseUnit: 'ML_PER_L_WATER',
        dose: 0.5,
        route: 'WATER',
        frequency: 'DAILY',
        days: 7,
        water: 292,
        egg: 0,
        meat: 0,
        instructions: 'Morning water for 7 days.',
      },
      {
        v: 'AD3E',
        doseUnit: 'G_PER_KG_FEED',
        dose: 0.5,
        route: 'FEED',
        frequency: 'DAILY',
        days: 7,
        feed: 134,
        egg: 0,
        meat: 0,
        instructions: 'Mix evenly in the daily feed for 7 days.',
      },
    ],
  },
  {
    key: 'R1',
    consult: 'C1',
    diagnosis: 'CRD complicated with E. coli (CCRD)',
    validDays: 30,
    notes: 'Improve ventilation, replace wet litter, keep ammonia low.',
    lines: [
      {
        v: 'ENRO',
        doseUnit: 'ML_PER_L_WATER',
        dose: 0.5,
        route: 'WATER',
        frequency: 'DAILY',
        days: 5,
        water: 400,
        egg: 10,
        meat: 8,
        instructions:
          'Give in drinking water for 5 days; make fresh medicated water every morning; no other water source.',
      },
      {
        v: 'LIVER',
        doseUnit: 'ML_PER_L_WATER',
        dose: 0.5,
        route: 'WATER',
        frequency: 'DAILY',
        days: 3,
        water: 400,
        egg: 0,
        meat: 0,
        instructions: 'Start after the antibiotic course.',
      },
    ],
  },
  {
    key: 'R2',
    consult: 'C2',
    diagnosis: 'Infectious bronchitis (suspected) - drop in egg production',
    validDays: 30,
    notes: 'Keep shell grit available. Repeat the premix monthly for 3 months.',
    repeat: { everyDays: 30, totalCycles: 3 },
    lines: [
      {
        v: 'AD3E',
        doseUnit: 'G_PER_KG_FEED',
        dose: 0.5,
        route: 'FEED',
        frequency: 'DAILY',
        days: 7,
        feed: 99,
        egg: 0,
        meat: 0,
        instructions: 'Mix in feed for 7 days.',
      },
      {
        v: 'LIVER',
        doseUnit: 'ML_PER_L_WATER',
        dose: 0.5,
        route: 'WATER',
        frequency: 'DAILY',
        days: 5,
        water: 215,
        egg: 0,
        meat: 0,
        instructions: 'Morning water for 5 days.',
      },
    ],
  },
  {
    key: 'R3',
    consult: 'C4',
    diagnosis: 'Newcastle disease booster (Lasota) - routine; mild heat stress',
    validDays: 30,
    notes: 'Run foggers at noon; cool water in drinkers.',
    lines: [
      {
        v: 'LASOTA',
        doseUnit: 'DOSE_PER_BIRD',
        dose: 1,
        route: 'WATER',
        frequency: 'ONCE',
        days: 1,
        egg: 0,
        meat: 0,
        override: [
          3000,
          'Pack unit is IU: 1 dose per bird for 2,848 birds, rounded up to 3 packs of 1000 doses',
        ],
        instructions:
          'Withhold water 1 hour before; mix in chlorine-free water with skimmed milk powder 2 g/L; finish within 1 hour.',
      },
      {
        v: 'LIVER',
        doseUnit: 'ML_PER_L_WATER',
        dose: 0.5,
        route: 'WATER',
        frequency: 'DAILY',
        days: 3,
        water: 342,
        egg: 0,
        meat: 0,
        instructions: 'Start the day after vaccination.',
      },
    ],
  },
  {
    key: 'R5',
    consult: 'C6',
    diagnosis: 'Infectious bursal disease (Gumboro) - supportive care',
    validDays: 30,
    notes: 'No live vaccine for 10 days. Strict footbath and visitor control.',
    lines: [
      {
        v: 'LIVER',
        doseUnit: 'ML_PER_L_WATER',
        dose: 0.5,
        route: 'WATER',
        frequency: 'DAILY',
        days: 5,
        water: 350,
        egg: 0,
        meat: 0,
        instructions: 'Morning water for 5 days.',
      },
      {
        v: 'AD3E',
        doseUnit: 'G_PER_KG_FEED',
        dose: 0.5,
        route: 'FEED',
        frequency: 'DAILY',
        days: 5,
        feed: 230,
        egg: 0,
        meat: 0,
        instructions: 'Mix in feed for 5 days.',
      },
    ],
  },
];

// ── labs ──

const LAB = {
  name: 'FarmX Poultry Diagnostic Lab, Eluru',
  address: 'Door 23-5-14, R.R. Pet, Eluru, Andhra Pradesh 534002',
};
const CATEGORIES = [
  ['SEROLOGY', 'Serology', 1],
  ['MICROBIOLOGY', 'Microbiology', 2],
  ['PATHOLOGY', 'Pathology', 3],
  ['PARASITOLOGY', 'Parasitology', 4],
  ['FEED_WATER', 'Feed & water', 5],
] as const;
const STEPS = [
  {
    key: 'PICKUP_SCHEDULED',
    title: 'Pickup scheduled',
    description: 'Our collection agent visits your farm in the chosen slot.',
  },
  {
    key: 'SAMPLE_COLLECTED',
    title: 'Sample collected',
    description: 'Samples are packed on ice and labelled at the farm.',
  },
  {
    key: 'AT_LAB',
    title: 'At the lab',
    description: 'Samples are received and given an accession number.',
  },
  { key: 'TESTING', title: 'Testing', description: 'The test is running at the lab.' },
  {
    key: 'RESULT_READY',
    title: 'Report ready',
    description: 'A vet-checked report is available in the app.',
  },
];
interface TestDef {
  key: string;
  cat: string;
  name: string;
  sample: string;
  price: string;
  tat: number;
  guide: string;
  template: 'TITRE_DISTRIBUTION' | 'LIMIT_PASS_FAIL' | 'AST_TABLE' | 'TEXT';
  config: object | null;
}
const TESTS: TestDef[] = [
  {
    key: 'T1',
    cat: 'SEROLOGY',
    name: 'Newcastle disease HI titre',
    sample: 'BLOOD_SERUM',
    price: '650.00',
    tat: 2,
    template: 'TITRE_DISTRIBUTION',
    guide: '2 ml clotted blood from 15 birds (wing vein); keep tubes upright and chilled.',
    config: {
      target: 6,
      unit: 'log2',
      bands: [
        { min: 0, label: 'Unprotected' },
        { min: 4, label: 'Low' },
        { min: 6, label: 'Protective' },
        { min: 9, label: 'Very high (check for field challenge)' },
      ],
    },
  },
  {
    key: 'T2',
    cat: 'SEROLOGY',
    name: 'Infectious bronchitis HI titre',
    sample: 'BLOOD_SERUM',
    price: '900.00',
    tat: 3,
    template: 'TITRE_DISTRIBUTION',
    guide: '2 ml clotted blood from 15 birds; same birds as the ND titre if both are booked.',
    config: {
      target: 5,
      unit: 'log2',
      bands: [
        { min: 0, label: 'Low' },
        { min: 5, label: 'Protective' },
        { min: 9, label: 'High (suggests field infection)' },
      ],
    },
  },
  {
    key: 'T3',
    cat: 'SEROLOGY',
    name: 'Gumboro (IBD) antibody ELISA',
    sample: 'BLOOD_SERUM',
    price: '1000.00',
    tat: 3,
    template: 'TITRE_DISTRIBUTION',
    guide: '1 ml serum from 15 to 20 birds; avoid haemolysed samples.',
    config: {
      target: 10,
      unit: 'titre group',
      bands: [
        { min: 0, label: 'Low' },
        { min: 10, label: 'Vaccinal' },
        { min: 14, label: 'High (field challenge)' },
      ],
    },
  },
  {
    key: 'T4',
    cat: 'MICROBIOLOGY',
    name: 'Antibiotic sensitivity test (E. coli)',
    sample: 'CARCASS',
    price: '1200.00',
    tat: 4,
    template: 'AST_TABLE',
    guide: '3 fresh dead birds (less than 6 hours) or heart / liver swabs in transport medium.',
    config: {
      antibiotics: [
        'Enrofloxacin',
        'Doxycycline',
        'Amoxicillin',
        'Colistin',
        'Neomycin',
        'Gentamicin',
        'Florfenicol',
        'Tylosin',
        'Trimethoprim-sulfa',
      ],
    },
  },
  {
    key: 'T5',
    cat: 'PATHOLOGY',
    name: 'Post-mortem examination',
    sample: 'CARCASS',
    price: '500.00',
    tat: 1,
    template: 'TEXT',
    guide: '3 to 5 fresh dead or sick birds in a sealed bag on ice; do not freeze.',
    config: null,
  },
  {
    key: 'T6',
    cat: 'PARASITOLOGY',
    name: 'Faecal oocyst count (coccidiosis)',
    sample: 'DROPPINGS',
    price: '400.00',
    tat: 1,
    template: 'LIMIT_PASS_FAIL',
    guide: 'Fresh droppings from 10 spots across the shed, mixed in one container.',
    config: { limit: 5000, unit: 'OPG' },
  },
  {
    key: 'T7',
    cat: 'FEED_WATER',
    name: 'Drinking water bacterial count (TPC)',
    sample: 'WATER',
    price: '450.00',
    tat: 2,
    template: 'LIMIT_PASS_FAIL',
    guide: '500 ml from the drinker line end in the sterile bottle from the kit.',
    config: { limit: 100, unit: 'CFU/ml' },
  },
  {
    key: 'T8',
    cat: 'FEED_WATER',
    name: 'Feed aflatoxin B1',
    sample: 'FEED',
    price: '1100.00',
    tat: 3,
    template: 'LIMIT_PASS_FAIL',
    guide: '1 kg feed taken from 5 bags or 5 feeder points, mixed.',
    config: { limit: 20, unit: 'ppb' },
  },
  {
    key: 'T9',
    cat: 'SEROLOGY',
    name: 'Mycoplasma gallisepticum plate agglutination',
    sample: 'BLOOD_SERUM',
    price: '550.00',
    tat: 1,
    template: 'TEXT',
    guide: '1 ml serum from 20 birds.',
    config: null,
  },
];
const SLOTS = [
  ['SL1', at(-8, '09:00'), at(-8, '12:00'), 'WG', 10],
  ['SL2', at(-5, '09:00'), at(-5, '12:00'), 'WG', 10],
  ['SL3', at(-1, '16:00'), at(-1, '19:00'), 'WG', 8],
  ['SL4', at(1, '09:00'), at(1, '12:00'), 'WG', 10],
  ['SL5', at(2, '09:00'), at(2, '12:00'), null, 10],
  ['SL6', at(3, '09:00'), at(3, '12:00'), null, 10],
] as const;
interface LabResultDef {
  test: string;
  data: object;
  remarks: string;
  released: boolean;
  at: Date;
}
interface LabDef {
  key: string;
  farm: FarmKey;
  flock: string;
  slot: string;
  consult?: string;
  tests: string[];
  status: 'COMPLETED' | 'TESTING' | 'PICKUP_SCHEDULED' | 'CANCELLED';
  created: Date;
  note: string;
  times: Partial<
    Record<'kit' | 'collected' | 'atLab' | 'testing' | 'ready' | 'viewed' | 'released', Date>
  >;
  accession?: string;
  results?: LabResultDef[];
}
const LABS: LabDef[] = [
  {
    key: 'L1',
    farm: 'F2',
    flock: 'FL2a',
    slot: 'SL1',
    consult: 'C1',
    tests: ['T4', 'T5'],
    status: 'COMPLETED',
    created: at(-9, '12:00'),
    note: 'Sensitivity test advised by Dr. Kakarla after the CRD consult.',
    times: {
      kit: at(-8, '08:00'),
      collected: at(-8, '10:40'),
      atLab: at(-8, '15:30'),
      testing: at(-7, '09:00'),
      ready: at(-5, '17:00'),
      viewed: at(-5, '19:12'),
    },
    accession: 'ELR-2611-0412',
    results: [
      {
        test: 'T4',
        released: true,
        at: at(-5, '15:20'),
        remarks: 'E. coli isolated in pure culture from heart and liver swabs.',
        data: {
          rows: [
            { antibiotic: 'Enrofloxacin', result: 'S', mic: '0.25' },
            { antibiotic: 'Doxycycline', result: 'I', mic: '8' },
            { antibiotic: 'Amoxicillin', result: 'R', mic: '>32' },
            { antibiotic: 'Colistin', result: 'S', mic: '1' },
            { antibiotic: 'Neomycin', result: 'S' },
            { antibiotic: 'Gentamicin', result: 'S' },
            { antibiotic: 'Florfenicol', result: 'S' },
            { antibiotic: 'Tylosin', result: 'R' },
            { antibiotic: 'Trimethoprim-sulfa', result: 'R' },
          ],
        },
      },
      {
        test: 'T5',
        released: true,
        at: at(-7, '13:00'),
        remarks: 'Findings fit the field diagnosis; continue the current treatment.',
        data: {
          text: '3 birds examined: fibrinous pericarditis and perihepatitis, airsacculitis with cheesy exudate, tracheal congestion. Consistent with colibacillosis secondary to CRD.',
        },
      },
    ],
  },
  {
    key: 'L6',
    farm: 'F1',
    flock: 'FL1a',
    slot: 'SL2',
    tests: ['T6'],
    status: 'CANCELLED',
    created: at(-6, '10:00'),
    note: 'Wet droppings in a few corners of the broiler shed.',
    times: {},
  },
  {
    key: 'L2',
    farm: 'F1',
    flock: 'FL1b',
    slot: 'SL2',
    consult: 'C2',
    tests: ['T1', 'T2'],
    status: 'COMPLETED',
    created: at(-6, '17:00'),
    note: 'Titres after the egg drop, as advised in the chat consult.',
    times: {
      kit: at(-5, '07:30'),
      collected: at(-5, '10:15'),
      atLab: at(-5, '14:00'),
      testing: at(-4, '10:00'),
      ready: at(-3, '16:30'),
      viewed: at(-3, '18:00'),
    },
    accession: 'ELR-2611-0431',
    results: [
      {
        test: 'T1',
        released: true,
        at: at(-3, '15:00'),
        remarks: 'Mean log2 6.6: protective ND immunity.',
        data: { titres: [7, 6, 8, 7, 5, 6, 7, 8, 6, 7, 6, 5, 7, 8, 6] },
      },
      {
        test: 'T2',
        released: true,
        at: at(-3, '16:10'),
        remarks: 'High, uneven IB titres (mean log2 9.8) suggest recent field infection.',
        data: { titres: [9, 10, 8, 11, 10, 9, 12, 10, 9, 11, 10, 8, 10, 11, 9] },
      },
    ],
  },
  {
    key: 'L3',
    farm: 'F2',
    flock: 'FL2b',
    slot: 'SL3',
    consult: 'C6',
    tests: ['T5', 'T3'],
    status: 'TESTING',
    created: at(-2, '12:50'),
    note: 'Sudden mortality in Shed B; Gumboro suspected.',
    times: {
      kit: at(-1, '14:00'),
      collected: at(-1, '17:10'),
      atLab: at(-1, '19:30'),
      testing: at(0, '09:30'),
    },
    accession: 'ELR-2612-0018',
    results: [
      {
        test: 'T5',
        released: false,
        at: at(0, '11:45'),
        remarks: 'Preliminary; ELISA pending.',
        data: {
          text: '5 birds: bursa swollen and oedematous with haemorrhages, thigh and breast muscle haemorrhages, kidneys swollen with urates.',
        },
      },
    ],
  },
  {
    key: 'L4',
    farm: 'F5',
    flock: 'FL5a',
    slot: 'SL4',
    consult: 'C5',
    tests: ['T8', 'T7'],
    status: 'PICKUP_SCHEDULED',
    created: at(0, '11:30'),
    note: 'Feed and water check advised by Dr. Nallamothu.',
    times: {},
  },
];

// ── chat (per farm + vet pair; vets have no login, so farmer messages + system cards) ──

type ChatItem =
  | { card: 'CONSULT_BOOKED'; consult: string }
  | { card: 'RX_ISSUED'; rx: string }
  | { text: string; at: Date; photo?: PhotoKey };
const CHATS: { farm: FarmKey; vet: string; items: ChatItem[] }[] = [
  {
    farm: 'F5',
    vet: 'V7',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C5' },
      { card: 'RX_ISSUED', rx: 'R4' },
      { text: 'Feed intake back to normal. Thank you doctor.', at: at(-10, '07:45') },
      { card: 'CONSULT_BOOKED', consult: 'C12' },
    ],
  },
  {
    farm: 'F2',
    vet: 'V1',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C1' },
      {
        text: 'Uploaded photos of Shed A birds in the booking. Please check before the call.',
        at: at(-10, '19:55'),
      },
      { card: 'RX_ISSUED', rx: 'R1' },
      { text: 'Opened one dead bird today, sharing the photo.', at: at(-8, '18:30'), photo: 'P12' },
      { text: 'Mortality down to 4 today. Continuing the medicine.', at: at(-7, '09:10') },
    ],
  },
  {
    farm: 'F1',
    vet: 'V6',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C2' },
      { text: 'Egg count today 640 from 859 birds. Shells are thin.', at: at(-6, '15:40') },
      {
        text: 'This is the cage row with most of the thin-shell eggs.',
        at: at(-6, '15:41'),
        photo: 'P4',
      },
      { card: 'RX_ISSUED', rx: 'R2' },
    ],
  },
  {
    farm: 'F4',
    vet: 'V5',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C3' },
      {
        text: 'Applied iodine on the scabs. Birds eating better today. When should I vaccinate the rest?',
        at: at(-3, '18:00'),
      },
    ],
  },
  {
    farm: 'F3',
    vet: 'V3',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C4' },
      { card: 'RX_ISSUED', rx: 'R3' },
      {
        text: 'Vaccination done this morning in drinking water. All birds drank within 1 hour.',
        at: at(-2, '08:30'),
      },
    ],
  },
  {
    farm: 'F2',
    vet: 'V2',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C6' },
      { text: 'Droppings this morning.', at: at(-2, '12:15'), photo: 'P9' },
      { card: 'RX_ISSUED', rx: 'R5' },
      {
        text: 'Sent 5 dead birds with the lab pickup person yesterday evening. 21 deaths today.',
        at: at(-1, '09:00'),
      },
    ],
  },
  {
    farm: 'F6',
    vet: 'V5',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C7' },
      {
        text: 'Separated the sick birds. Dispensary doctor will vaccinate the rest on Monday.',
        at: at(0, '08:05'),
      },
    ],
  },
  {
    farm: 'F1',
    vet: 'V1',
    items: [
      { card: 'CONSULT_BOOKED', consult: 'C10' },
      {
        text: 'Booked for tomorrow 11 am. Shared a shed photo in the booking.',
        at: at(0, '09:20'),
      },
    ],
  },
  { farm: 'F2', vet: 'V4', items: [{ card: 'CONSULT_BOOKED', consult: 'C11' }] },
  { farm: 'F3', vet: 'V2', items: [{ card: 'CONSULT_BOOKED', consult: 'C13' }] },
];

const OPTIONS = [
  ...(
    [
      ['RANIKHET', 'Ranikhet (Newcastle disease)'],
      ['GUMBORO', 'Gumboro (IBD)'],
      ['CRD', 'CRD / Mycoplasma'],
      ['COLIBACILLOSIS', 'E. coli infection'],
      ['COCCIDIOSIS', 'Coccidiosis'],
      ['FOWL_POX', 'Fowl pox'],
      ['INFECTIOUS_BRONCHITIS', 'Infectious bronchitis'],
      ['HEAT_STRESS', 'Heat stress'],
      ['AFLATOXICOSIS', 'Aflatoxicosis'],
    ] as const
  ).map(([code, label], i) => ({ kind: 'DISEASE_TAG' as const, code, label, sortOrder: i + 1 })),
  ...(
    [
      ['CLEAR_ADVICE', 'Clear advice'],
      ['QUICK_RESPONSE', 'Quick response'],
      ['KNOWLEDGEABLE', 'Knowledgeable'],
      ['PATIENT_LISTENER', 'Patient listener'],
      ['ACCURATE_DIAGNOSIS', 'Accurate diagnosis'],
      ['VALUE_FOR_MONEY', 'Value for money'],
    ] as const
  ).map(([code, label], i) => ({ kind: 'REVIEW_TAG' as const, code, label, sortOrder: i + 1 })),
];
const HOLIDAYS: [string, string, boolean][] = [
  ['2026-12-25', 'Christmas', false],
  ['2026-12-31', 'Year-end stock audit (Eluru warehouse vets)', true],
  ['2027-01-14', 'Makar Sankranti', false],
  ['2027-01-15', 'Kanuma', false],
  ['2027-01-26', 'Republic Day', false],
];

function fail(what: string): never {
  throw new Error(`seed: missing ${what}`);
}

// ── images ──

const portraitSvg = (l: Look, initials: string) => {
  const hairBack =
    l.style === 'long'
      ? `<path d="M192 262 C180 140 250 112 300 112 C356 112 424 140 408 262 L420 430 C380 452 220 452 180 430 Z" fill="${l.hair}"/>`
      : '';
  const hairFront = {
    short: `<path d="M200 252 C192 160 250 128 300 128 C362 128 412 162 400 252 C392 205 360 186 300 188 C244 188 212 205 200 252 Z" fill="${l.hair}"/>`,
    long: `<path d="M200 250 C204 160 258 138 300 140 C352 140 402 170 400 250 C380 200 330 176 300 180 C268 180 222 200 200 250 Z" fill="${l.hair}"/>`,
    bun: `<circle cx="300" cy="138" r="44" fill="${l.hair}"/><path d="M200 250 C204 168 256 150 300 152 C350 152 400 176 400 250 C382 206 334 186 300 188 C266 188 220 206 200 250 Z" fill="${l.hair}"/>`,
    bald: `<path d="M204 262 C200 226 210 206 222 196 C214 226 216 246 222 268 Z M396 262 C400 226 390 206 378 196 C386 226 384 246 378 268 Z" fill="${l.hair}"/>`,
  }[l.style];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 600 600">
<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${l.bg[0]}"/><stop offset="1" stop-color="${l.bg[1]}"/></linearGradient></defs>
<rect width="600" height="600" fill="url(#bg)"/>
${hairBack}
<rect x="262" y="320" width="76" height="100" rx="24" fill="${l.skin}"/>
<rect x="262" y="320" width="76" height="40" fill="#000" fill-opacity="0.12"/>
<path d="M80 600 C92 468 168 410 300 404 C432 410 508 468 520 600 Z" fill="#fbfbfb" stroke="#d6dbe1" stroke-width="3"/>
<path d="M246 408 L300 506 L354 408 Z" fill="${l.shirt}"/>
${l.tie === undefined ? '' : `<path d="M292 420 L308 420 L315 498 L300 520 L285 498 Z" fill="${l.tie}"/>`}
<path d="M238 406 L300 522 L262 600 L196 600 Z" fill="#f0f2f5" stroke="#d6dbe1" stroke-width="3"/>
<path d="M362 406 L300 522 L338 600 L404 600 Z" fill="#f0f2f5" stroke="#d6dbe1" stroke-width="3"/>
<path d="M232 418 C224 498 248 540 300 546 C352 540 376 498 368 418" fill="none" stroke="#37474f" stroke-width="9" stroke-linecap="round"/>
<circle cx="300" cy="553" r="17" fill="#b0bec5" stroke="#37474f" stroke-width="6"/>
<rect x="398" y="470" width="86" height="28" rx="5" fill="#1565c0"/>
<text x="441" y="490" text-anchor="middle" font-family="Arial, sans-serif" font-size="17" font-weight="bold" fill="#fff">${esc(initials)}</text>
<ellipse cx="204" cy="272" rx="17" ry="27" fill="${l.skin}"/><ellipse cx="396" cy="272" rx="17" ry="27" fill="${l.skin}"/>
<ellipse cx="300" cy="262" rx="98" ry="118" fill="${l.skin}"/>
${hairFront}
<path d="M240 236 Q262 224 284 234" stroke="${l.hair}" stroke-width="7" fill="none" stroke-linecap="round"/>
<path d="M316 234 Q338 224 360 236" stroke="${l.hair}" stroke-width="7" fill="none" stroke-linecap="round"/>
<ellipse cx="262" cy="262" rx="9" ry="10" fill="#241c18"/><ellipse cx="338" cy="262" rx="9" ry="10" fill="#241c18"/>
<circle cx="265" cy="258" r="3" fill="#fff"/><circle cx="341" cy="258" r="3" fill="#fff"/>
<path d="M300 270 Q290 304 298 312 Q306 316 314 310" stroke="#000" stroke-opacity="0.35" stroke-width="4" fill="none" stroke-linecap="round"/>
${l.moustache === true ? `<path d="M262 328 Q300 308 338 328 Q300 322 262 328 Z" fill="${l.hair}"/>` : ''}
<path d="M270 338 Q300 360 330 338" stroke="#7b3030" stroke-width="6" fill="none" stroke-linecap="round"/>
${l.glasses === true ? '<g fill="none" stroke="#263238" stroke-width="5"><rect x="230" y="240" width="62" height="44" rx="12"/><rect x="308" y="240" width="62" height="44" rx="12"/><path d="M292 260 L308 260"/></g>' : ''}
</svg>`;
};

const certificateSvg = (lines: {
  title: string;
  subtitle: string;
  body: string[];
  footer: string;
}) => {
  const body = lines.body
    .map(
      (t, i) =>
        `<text x="700" y="${String(380 + i * 62)}" text-anchor="middle" font-family="Georgia, serif" font-size="${i === 1 ? 46 : 28}" fill="${i === 1 ? '#1a237e' : '#333'}" ${i === 1 ? 'font-weight="bold"' : ''}>${esc(t)}</text>`,
    )
    .join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="990" viewBox="0 0 1400 990">
<rect width="1400" height="990" fill="#fbf7ec"/>
<rect x="30" y="30" width="1340" height="930" fill="none" stroke="#8d6e3f" stroke-width="10"/>
<rect x="52" y="52" width="1296" height="886" fill="none" stroke="#c9a96b" stroke-width="3"/>
<text x="700" y="170" text-anchor="middle" font-family="Georgia, serif" font-size="62" fill="#4e342e">${esc(lines.title)}</text>
<text x="700" y="225" text-anchor="middle" font-family="Arial, sans-serif" font-size="26" fill="#6d6d6d">${esc(lines.subtitle)}</text>
<path d="M420 262 L980 262" stroke="#c9a96b" stroke-width="3"/>
${body}
<text x="700" y="880" text-anchor="middle" font-family="Arial, sans-serif" font-size="22" fill="#b71c1c">${esc(lines.footer)}</text>
<text x="700" y="560" text-anchor="middle" transform="rotate(-22 700 520)" font-family="Arial, sans-serif" font-size="170" font-weight="bold" fill="#c62828" fill-opacity="0.10">SPECIMEN</text>
</svg>`;
};

const webp = (input: Buffer, maxW = 1920, maxH = 1080) =>
  sharp(input, { limitInputPixels: 40_000_000 })
    .rotate()
    .resize({ width: maxW, height: maxH, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toBuffer();

const CACHE = join(tmpdir(), 'farmx-vet-seed');
mkdirSync(CACHE, { recursive: true });
const commonsPage = (file: string) =>
  `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(file.replace(/ /g, '_'))}`;
async function downloadCommons(file: string): Promise<Buffer> {
  const cached = join(CACHE, createHash('sha1').update(file).digest('hex'));
  if (existsSync(cached)) return readFileSync(cached);
  const url = `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(file)}?width=1600`;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const res = await fetch(url, {
      headers: { 'user-agent': 'FarmXSeed/1.0 (vet-service test data)' },
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(cached, buf);
      return buf;
    }
    if (res.status !== 429 && res.status < 500)
      throw new Error(`Commons ${file}: HTTP ${String(res.status)}`);
    await new Promise((r) => setTimeout(r, attempt * 4000));
  }
  throw new Error(`Commons ${file}: still rate-limited`);
}

// ── storage (media-service layout) ──

const FOLDER = env('BUCKET_FOLDER_PATH')
  .trim()
  .replace(/^\/+|\/+$/g, '');
const BUCKET = env('AWS_BUCKET_NAME');
const s3 = new s3sdk.S3Client({
  endpoint: env('AWS_ENDPOINT'),
  region: env('AWS_REGION'),
  forcePathStyle: false,
  credentials: {
    accessKeyId: env('AWS_ACCESS_KEY_ID'),
    secretAccessKey: env('AWS_SECRET_ACCESS_KEY'),
  },
  maxAttempts: 3,
});
const publicUrl = (key: string) => {
  const path = key.split('/').map(encodeURIComponent).join('/');
  const base = process.env.MEDIA_PUBLIC_BASE_URL;
  if (base !== undefined && base !== '') return `${base.replace(/\/+$/, '')}/${path}`;
  const endpoint = new URL(env('AWS_ENDPOINT'));
  return `${endpoint.protocol}//${BUCKET}.${endpoint.host}/${path}`;
};
async function headSize(key: string): Promise<number | null> {
  try {
    const r = await s3.send(new s3sdk.HeadObjectCommand({ Bucket: BUCKET, Key: key }));
    return r.ContentLength ?? 0;
  } catch (e) {
    const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404 || status === 403) return null;
    throw e;
  }
}
const assets = { uploaded: [] as string[], kept: [] as string[] };
const PREVIEW = join(CACHE, 'preview');
/** Ensures the object exists; `make` runs only when it is missing. Returns its size. */
async function ensure(
  key: string,
  isPublic: boolean,
  make: () => Promise<Buffer>,
): Promise<number> {
  const have = await headSize(key);
  if (have !== null) {
    assets.kept.push(key);
    return have;
  }
  const body = await make();
  if (DRY) {
    mkdirSync(PREVIEW, { recursive: true });
    writeFileSync(join(PREVIEW, key.replace(/\//g, '_')), body);
  } else {
    await s3.send(
      new s3sdk.PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        Body: body,
        ContentType: 'image/webp',
        ContentLength: body.length,
        ACL: isPublic ? 'public-read' : 'private',
        CacheControl: isPublic ? 'public, max-age=31536000, immutable' : 'private, max-age=300',
      }),
    );
  }
  assets.uploaded.push(key);
  return body.length;
}

// ── main ──

const counts: Record<string, { inserted: number; existing: number }> = {};
const tally = (name: string, inserted: number, existing: number) => {
  const c = (counts[name] ??= { inserted: 0, existing: 0 });
  c.inserted += inserted;
  c.existing += existing;
};
interface Delegate {
  findMany(a: object): Promise<{ id: string }[]>;
  createMany(a: object): Promise<{ count: number }>;
}
/** Inserts the rows whose id is not there yet (never touches existing rows). Returns new ids. */
async function insertNew(
  name: string,
  d: unknown,
  rows: ({ id: string } & Record<string, unknown>)[],
): Promise<Set<string>> {
  if (rows.length === 0) return new Set();
  const delegate = d as Delegate;
  const have = new Set(
    (
      await delegate.findMany({
        where: { id: { in: rows.map((r) => r.id) } },
        select: { id: true },
      })
    ).map((r) => r.id),
  );
  const fresh = rows.filter((r) => !have.has(r.id));
  if (fresh.length > 0) await delegate.createMany({ data: fresh });
  tally(name, fresh.length, have.size);
  return new Set(fresh.map((r) => r.id));
}
/** Composite-key / unique-key tables: ON CONFLICT DO NOTHING. */
async function insertSkip(name: string, d: unknown, rows: object[]) {
  if (rows.length === 0) return;
  const { count } = await (d as Delegate).createMany({ data: rows, skipDuplicates: true });
  tally(name, count, rows.length - count);
}

const db = getDatabase({
  url: env('DATABASE_URL'),
  logger: createLogger({ service: 'vet-seed', level: 'warn' }),
  slowQueryMs: 60_000,
});
const signer = new RxSigner({
  RX_SIGNING_KEYS: env('RX_SIGNING_KEYS'),
  RX_SIGNING_KID: env('RX_SIGNING_KID'),
});

class DryRunRollback extends Error {}

async function main() {
  // 1. existing rows
  const staff = await db.$queryRaw<{ id: string; email: string }[]>`
    SELECT "id", "email" FROM "users"
    WHERE "email" IN (${STAFF_EMAILS.admin}, ${STAFF_EMAILS.approver}) AND "userType" = 'INTERNAL' AND "deletedAt" IS NULL`;
  const ADMIN = staff.find((s) => s.email === STAFF_EMAILS.admin)?.id ?? fail('staff admin user');
  const APPROVER =
    staff.find((s) => s.email === STAFF_EMAILS.approver)?.id ?? fail('staff approver user');
  const [wh] = await db.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "warehouse_warehouses" WHERE "code" = ${WAREHOUSE_CODE} AND "deletedAt" IS NULL`;
  const NODE = wh?.id ?? fail(`warehouse ${WAREHOUSE_CODE}`);
  const farmRows = await db.$queryRaw<
    { code: string; id: string; userId: string; status: string; fullName: string | null }[]
  >`
    SELECT f."farmCode" AS code, f."id", o."userId", f."status"::text AS status, u."fullName"
    FROM "farms" f JOIN "farm_owners" o ON o."id" = f."ownerId" JOIN "users" u ON u."id" = o."userId"
    WHERE f."farmCode" = ANY(${Object.values(FARMS)}) AND f."deletedAt" IS NULL AND u."deletedAt" IS NULL`;
  const farm = (k: FarmKey) => {
    const f =
      farmRows.find((r) => r.code === FARMS[k]) ?? fail(`farm ${FARMS[k]} with an owner user`);
    if (f.status !== 'ACTIVE') fail(`ACTIVE farm ${FARMS[k]}`);
    return f;
  };
  (Object.keys(FARMS) as FarmKey[]).forEach(farm);
  const applicants = await db.$queryRaw<{ id: string; phone: string }[]>`
    SELECT "id", "phone" FROM "users"
    WHERE "phone" = ANY(${Object.values(APPLICANT_PHONES)}) AND "userType" = 'CUSTOMER' AND "deletedAt" IS NULL`;
  const applicant = (k: keyof typeof APPLICANT_PHONES) =>
    applicants.find((a) => a.phone === APPLICANT_PHONES[k]) ??
    fail(`applicant ${APPLICANT_PHONES[k]}`);
  const variantRows = await db.$queryRaw<
    {
      product: string;
      variant: string;
      productId: string;
      variantId: string;
      packSize: string;
      packUnit: string;
      manufacturer: string | null;
      genericName: string | null;
      isAntimicrobial: boolean;
      egg: number | null;
      meat: number | null;
      image: string | null;
    }[]
  >`
    SELECT p."name" AS product, v."name" AS variant, p."id" AS "productId", v."id" AS "variantId",
      v."packSize"::text AS "packSize", l."code" AS "packUnit", p."manufacturerName" AS manufacturer,
      p."genericName" AS "genericName", p."isAntimicrobial" AS "isAntimicrobial",
      p."withdrawalEggDays" AS egg, p."withdrawalMeatDays" AS meat,
      COALESCE(
        (SELECT m."url" FROM "product_media" m WHERE m."variantId" = v."id" AND m."kind" = 'IMAGE' AND m."deletedAt" IS NULL ORDER BY m."sortOrder" LIMIT 1),
        (SELECT m."url" FROM "product_media" m WHERE m."productId" = p."id" AND m."variantId" IS NULL AND m."kind" = 'IMAGE' AND m."deletedAt" IS NULL ORDER BY m."sortOrder" LIMIT 1)
      ) AS image
    FROM "products" p
    JOIN "product_variants" v ON v."productId" = p."id" AND v."isActive" AND v."deletedAt" IS NULL
    JOIN "product_lookups" l ON l."id" = v."packUnitId"
    WHERE p."status" = 'PUBLISHED' AND p."deletedAt" IS NULL`;
  const variant = (k: VariantKey) => {
    const [p, v] = VARIANTS[k];
    const row =
      variantRows.find((r) => r.product === p && r.variant === v) ??
      fail(`published variant ${p} / ${v}`);
    if (row.image === null) fail(`image of ${p} / ${v}`);
    return row;
  };
  (Object.keys(VARIANTS) as VariantKey[]).forEach(variant);

  // 2. files (before the transaction: keys are fixed, so a failed run re-uses what it uploaded)
  const vetId = (k: string) => sid(`vet:${k}`, at(-30, '09:00'));
  const photoUrls = new Map<string, string>();
  for (const v of VETS) {
    const id = sid(`photo:${v.key}`, at(-30, '09:00'));
    const initials = v.name
      .replace(/^Dr\.\s*/, '')
      .split(/\s+/)
      .map((w) => w.charAt(0))
      .join('')
      .slice(0, 3);
    const svg = Buffer.from(portraitSvg(v.look, `Dr. ${initials}`));
    const key = `${FOLDER}/${id}-t.webp`;
    await ensure(key, true, () => webp(svg));
    await ensure(`${FOLDER}/${id}-t200.webp`, true, () =>
      sharp(svg)
        .resize({ width: 200, height: 200, fit: 'inside' })
        .webp({ quality: 70 })
        .toBuffer(),
    );
    photoUrls.set(v.key, publicUrl(key));
  }
  const docFile = async (owner: string, kind: 'CERTIFICATE' | 'EDUCATION', svg: string) => {
    const key = `${FOLDER}/vet/${sid(`doc:${owner}:${kind}`, at(-31, '18:00'))}.webp`;
    const size = await ensure(key, false, () => webp(Buffer.from(svg)));
    return { key, size };
  };
  const certSvg = (
    name: string,
    degrees: readonly string[],
    council: string,
    regNo: string,
    validTill: string,
  ) =>
    certificateSvg({
      title: 'Certificate of Registration',
      subtitle: 'Veterinary practitioner register - specimen',
      body: [
        'This specimen records that',
        name,
        `holding ${degrees.join(', ')}`,
        `is entered in the register of the ${council}`,
        `Registration No. ${regNo}   ·   Valid till ${validTill}`,
      ],
      footer: 'Not a real certificate · generated for FarmX vet-service test data',
    });
  const eduSvg = (name: string, degree: string) =>
    certificateSvg({
      title: 'Degree Certificate',
      subtitle: 'University degree - specimen',
      body: [
        'This specimen certifies that',
        name,
        'has been admitted to the degree of',
        degree,
        'State Veterinary University (specimen)',
      ],
      footer: 'Not a real certificate · generated for FarmX vet-service test data',
    });
  const vetDocs = new Map<
    string,
    { cert: { key: string; size: number }; edu: { key: string; size: number } }
  >();
  for (const v of VETS)
    vetDocs.set(v.key, {
      cert: await docFile(
        v.key,
        'CERTIFICATE',
        certSvg(v.name, v.degrees, COUNCIL, v.regNo, v.validTill),
      ),
      edu: await docFile(v.key, 'EDUCATION', eduSvg(v.name, v.university)),
    });
  const appDocs = new Map<
    string,
    { cert: { key: string; size: number }; edu: { key: string; size: number } }
  >();
  for (const a of APPLICATIONS)
    appDocs.set(a.key, {
      cert: await docFile(
        a.key,
        'CERTIFICATE',
        certSvg(a.name, a.degrees, a.council, a.regNo, a.validTill),
      ),
      edu: await docFile(a.key, 'EDUCATION', eduSvg(a.name, `${a.degrees[0]}, ${String(a.since)}`)),
    });
  const photos = new Map<PhotoKey, { key: string; size: number }>();
  for (const [k, [file]] of Object.entries(PHOTOS) as [PhotoKey, readonly [string, string]][]) {
    const key = `${FOLDER}/vet-clinical/${sid(`photo-clinical:${k}`, at(-14, '12:00'))}.webp`;
    photos.set(k, {
      key,
      size: await ensure(key, false, async () => webp(await downloadCommons(file))),
    });
  }

  // 3. rows, all in one transaction
  try {
    await db.$transaction(
      async (tx) => {
        // options + settings
        await insertSkip(
          'vet_options',
          tx.vetOption,
          OPTIONS.map((o) => ({ id: sid(`option:${o.kind}:${o.code}`), ...o, updatedBy: ADMIN })),
        );
        await insertSkip(
          'vet_settings',
          tx.vetSetting,
          Object.entries(SETTINGS).map(([key, s]) => ({ key, value: s.default, updatedBy: ADMIN })),
        );

        // vets (rating / consult totals = the seeded reviews / completed consults)
        const reviewsOf = (vk: string) =>
          CONSULTS.filter((c) => c.vet === vk && c.review !== undefined);
        await insertNew(
          'vets',
          tx.vet,
          VETS.map((v) => ({
            id: vetId(v.key),
            userId: null,
            kind: v.warehouse ? 'WAREHOUSE' : 'FREELANCE',
            nodeId: v.warehouse ? NODE : null,
            name: v.name,
            photoUrl: photoUrls.get(v.key) ?? fail('photo'),
            degrees: v.degrees,
            title: v.title,
            about: v.about,
            specialities: v.specialities,
            languages: v.languages,
            territoryCodes: v.territories,
            serviceTypes: v.serviceTypes,
            modes: v.modes,
            clinicName: v.clinic?.[0] ?? null,
            clinicAddress: v.clinic?.[1] ?? null,
            practiceSince: v.since,
            registrationNo: v.regNo,
            council: COUNCIL,
            registrationValidTill: new Date(`${v.validTill}T00:00:00Z`),
            registrationUpdatedBy: ADMIN,
            registrationVerifiedAt: v.verified ? at(-29, '11:00') : null,
            registrationVerifiedBy: v.verified ? APPROVER : null,
            fee: v.fee,
            status: 'ACTIVE',
            ratingSum: reviewsOf(v.key).reduce((s, c) => s + (c.review?.[0] ?? 0), 0),
            ratingCount: reviewsOf(v.key).length,
            consultCount: CONSULTS.filter((c) => c.vet === v.key && c.status === 'COMPLETED')
              .length,
            createdBy: ADMIN,
            createdAt: at(-30, '09:00'),
          })),
        );
        await insertNew(
          'vet_documents',
          tx.vetDocument,
          VETS.flatMap((v) => {
            const d = vetDocs.get(v.key) ?? fail('docs');
            return [
              {
                id: sid(`vetdoc:${v.key}:cert`, at(-30, '09:05')),
                vetId: vetId(v.key),
                type: 'CERTIFICATE',
                title: `${COUNCIL} registration`,
                specialities: [],
                mediaKey: d.cert.key,
                mime: 'image/webp',
                isPublic: false,
                sortOrder: 1,
                createdBy: ADMIN,
                createdAt: at(-30, '09:05'),
              },
              {
                id: sid(`vetdoc:${v.key}:edu`, at(-30, '09:06')),
                vetId: vetId(v.key),
                type: 'EDUCATION',
                title: v.university,
                specialities: v.specialities.slice(0, 2),
                mediaKey: d.edu.key,
                mime: 'image/webp',
                isPublic: true,
                sortOrder: 2,
                createdBy: ADMIN,
                createdAt: at(-30, '09:06'),
              },
            ];
          }),
        );
        await insertNew(
          'vet_applications',
          tx.vetApplication,
          APPLICATIONS.map((a) => {
            const u = applicant(a.key);
            const d = appDocs.get(a.key) ?? fail('app docs');
            return {
              id: sid(`application:${a.key}`, a.created),
              applicantUserId: u.id,
              phone: u.phone,
              name: a.name,
              email: a.email,
              degrees: [...a.degrees],
              title: 'Veterinary Surgeon',
              about: a.about,
              specialities: [...a.specialities],
              languages: ['EN', 'HI'],
              territoryCodes: [...a.territories],
              modes: ['VOICE', 'CHAT'],
              practiceSince: a.since,
              clinicName: null,
              clinicAddress: null,
              registrationNo: a.regNo,
              council: a.council,
              registrationValidTill: new Date(`${a.validTill}T00:00:00Z`),
              documents: [
                {
                  type: 'CERTIFICATE',
                  title: 'Council registration certificate',
                  key: d.cert.key,
                  mime: 'image/webp',
                  size: d.cert.size,
                },
                {
                  type: 'EDUCATION',
                  title: 'BVSc & AH degree certificate',
                  key: d.edu.key,
                  mime: 'image/webp',
                  size: d.edu.size,
                },
              ],
              status: a.status,
              decidedBy: a.status === 'REJECTED' ? ADMIN : null,
              decidedAt: a.status === 'REJECTED' ? at(-3, '15:00') : null,
              rejectReason:
                a.status === 'REJECTED'
                  ? 'Registration certificate expired on 31 Mar 2026. Please upload the renewed certificate and apply again.'
                  : null,
              createdAt: a.created,
            };
          }),
        );

        // availability
        await insertNew(
          'vet_availability_rules',
          tx.vetAvailabilityRule,
          VETS.flatMap((v) =>
            v.rules.flatMap(([days, from, to, slot, modes], ri) =>
              days.map((weekday) => {
                const [fh = 0, fm = 0] = from.split(':').map(Number);
                const [th = 0, tm = 0] = to.split(':').map(Number);
                return {
                  id: sid(`rule:${v.key}:${String(ri)}:${String(weekday)}`, at(-30, '09:10')),
                  vetId: vetId(v.key),
                  weekday,
                  startMinute: fh * 60 + fm,
                  endMinute: th * 60 + tm,
                  slotMinutes: slot,
                  modes,
                  createdBy: ADMIN,
                  createdAt: at(-30, '09:10'),
                };
              }),
            ),
          ),
        );
        await insertSkip(
          'vet_availability_versions',
          tx.vetAvailabilityVersion,
          VETS.map((v) => ({ vetId: vetId(v.key), version: 1, updatedBy: ADMIN })),
        );
        await insertNew('vet_time_off', tx.vetTimeOff, [
          {
            id: sid('timeoff:V3', at(-2, '10:00')),
            vetId: vetId('V3'),
            startsAt: at(6, '09:00'),
            endsAt: at(8, '19:00'),
            reason: 'Poultry health conference, Hyderabad',
            createdBy: ADMIN,
            createdAt: at(-2, '10:00'),
          },
          {
            id: sid('timeoff:V6', at(-1, '10:00')),
            vetId: vetId('V6'),
            startsAt: at(15, '00:00'),
            endsAt: at(16, '00:00'),
            reason: 'Family function',
            createdBy: ADMIN,
            createdAt: at(-1, '10:00'),
          },
        ]);
        await insertSkip(
          'vet_holidays',
          tx.vetHoliday,
          HOLIDAYS.map(([d, name, node]) => ({
            id: sid(`holiday:${d}`),
            date: new Date(`${d}T00:00:00Z`),
            name,
            nodeId: node ? NODE : null,
            createdBy: ADMIN,
          })),
        );

        // sheds, flocks, ledger, egg logs
        const shedId = (k: string) => sid(`shed:${k}`, at(-200, '08:00'));
        const flockId = (k: string) => sid(`flock:${k}`, at(flockDef(k).placed, '08:30'));
        await insertNew(
          'vet_sheds',
          tx.shed,
          SHEDS.map((s) => ({
            id: shedId(s.key),
            farmId: farm(s.farm).id,
            name: s.name,
            housing: s.housing,
            capacity: s.capacity,
            status: 'status' in s ? s.status : 'ACTIVE',
            createdBy: farm(s.farm).userId,
            createdAt: at(-200, '08:00'),
          })),
        );
        // Sold flocks first: their ledger needs them ACTIVE, and a shed holds one ACTIVE flock at a time.
        for (const group of [
          FLOCKS.filter((f) => f.sold !== undefined),
          FLOCKS.filter((f) => f.sold === undefined),
        ]) {
          const newFlocks = await insertNew(
            'vet_flocks',
            tx.flock,
            group.map((f) => ({
              id: flockId(f.key),
              shedId: shedId(f.shed),
              farmId: farm(f.farm).id,
              birdType: f.birdType,
              breed: f.breed,
              placedOn: date(f.placed),
              ageAtPlacementDays: f.age0,
              initialStrength: f.initial,
              currentCount: countAt(f, 0),
              avgWeightKg: f.weight?.[0] ?? null,
              weighedOn: f.weight === undefined ? null : date(f.weight[1]),
              createdBy: farm(f.farm).userId,
              createdAt: at(f.placed, '08:30'),
            })),
          );
          await insertNew(
            'vet_flock_adjustments',
            tx.flockAdjustment,
            group
              .filter((f) => newFlocks.has(flockId(f.key)))
              .flatMap((f) =>
                f.adj.map(([d, type, delta, reason], i) => ({
                  id: sid(`adj:${f.key}:${String(i)}`, at(d, '19:00')),
                  flockId: flockId(f.key),
                  effectiveDate: date(d),
                  type,
                  delta,
                  correctsType: type === 'CORRECTION' ? 'MORTALITY' : null,
                  reason: reason ?? null,
                  source: 'FARMER',
                  actorUserId: farm(f.farm).userId,
                  createdAt: at(d, '19:00'),
                })),
              ),
          );
          for (const f of group)
            if (f.sold !== undefined && newFlocks.has(flockId(f.key)))
              await tx.flock.update({
                where: { id: flockId(f.key) },
                data: { status: 'SOLD', closedAt: at(f.sold, '18:00'), version: { increment: 1 } },
              });
        }
        await insertSkip(
          'vet_flock_production_logs',
          tx.flockProductionLog,
          FLOCKS.flatMap((f) =>
            f.eggRate === undefined || f.sold !== undefined
              ? []
              : Array.from({ length: 14 }, (_, i) => -14 + i).map((d) => ({
                  flockId: flockId(f.key),
                  date: date(d),
                  eggsCollected: Math.round(
                    countAt(f, d) *
                      Math.min(
                        0.97,
                        (f.eggRate?.(d) ?? 0) + (jitter(`${f.key}:${String(d)}`) - 0.5) * 0.03,
                      ),
                  ),
                  updatedBy: farm(f.farm).userId,
                })),
          ),
        );

        // document numbers: existing rows keep theirs, new rows take the next counter values
        const numbers = async (
          kind: 'VC' | 'RX' | 'LT',
          model: unknown,
          field: string,
          ids: string[],
        ) => {
          const rows = (await (model as Delegate).findMany({
            where: { id: { in: ids } },
            select: { id: true, [field]: true },
          })) as unknown as Record<string, string>[];
          // A DRAFT prescription exists before it has its number.
          const map = new Map(
            rows.filter((r) => r[field] != null).map((r) => [r.id ?? '', r[field] ?? '']),
          );
          for (const id of ids)
            if (!map.has(id)) {
              const [row] = await tx.$queryRaw<{ lastNo: number }[]>`
                INSERT INTO "vet_doc_counters" ("kind", "year", "lastNo") VALUES (${kind}::"VetDocKind", 2026, 1)
                ON CONFLICT ("kind", "year") DO UPDATE SET "lastNo" = "vet_doc_counters"."lastNo" + 1 RETURNING "lastNo"`;
              map.set(id, docNo(kind, 2026, row?.lastNo ?? fail('counter')));
            }
          return map;
        };

        // consultations
        const consultId = (k: string) => sid(`consult:${k}`, consultDef(k).created);
        const consultNos = await numbers(
          'VC',
          tx.consultation,
          'consultNo',
          CONSULTS.map((c) => consultId(c.key)),
        );
        const timesOf = (c: ConsultDef) => {
          const slotEnd = plus(c.slot, c.minutes);
          const startedAt = plus(c.slot, c.type === 'INSTANT' ? 2 : 1);
          return {
            slotEnd,
            startedAt,
            endedAt: plus(startedAt, c.minutes - 4),
            queued: plus(c.created, 1),
          };
        };
        const consultFee = (c: ConsultDef) =>
          c.type === 'INSTANT'
            ? SETTINGS.instantFee.default
            : (VETS.find((v) => v.key === c.vet)?.fee ?? fail('fee'));
        await insertNew(
          'consultations',
          tx.consultation,
          CONSULTS.map((c) => {
            const f = flockDef(c.flock);
            const t = timesOf(c);
            const done = c.status === 'COMPLETED';
            const snapDay = Math.floor((c.created.getTime() - BASE_MS) / DAY);
            return {
              id: consultId(c.key),
              consultNo: consultNos.get(consultId(c.key)) ?? fail('consultNo'),
              farmerUserId: farm(c.farm).userId,
              farmId: farm(c.farm).id,
              shedId: shedId(f.shed),
              flockId: flockId(c.flock),
              flockSnapshot: {
                shedName: SHEDS.find((s) => s.key === f.shed)?.name ?? '',
                birdType: f.birdType,
                currentCount: countAt(f, snapDay),
                ageDays: ageAt(f, snapDay),
              },
              vetId: vetId(c.vet),
              bookingType: c.type,
              mode: c.mode,
              slotStart: c.slot,
              slotEnd: t.slotEnd,
              blockedUntil: t.slotEnd,
              status: c.status,
              prevStatus: done
                ? 'IN_PROGRESS'
                : c.status === 'CANCELLED_BY_FARMER'
                  ? 'HOLD'
                  : 'PENDING_PAYMENT',
              statusReason:
                c.status === 'CANCELLED_BY_FARMER'
                  ? 'Cancelled by the farmer before payment'
                  : null,
              fee: consultFee(c),
              feeQuoteVersion: 0,
              holdExpiresAt: c.type === 'SCHEDULED' ? plus(c.created, 10) : null,
              paymentExpiresAt:
                c.status === 'CANCELLED_BY_FARMER'
                  ? null
                  : plus(c.created, c.type === 'SCHEDULED' ? 11 : 10),
              firstQueuedAt: c.type === 'INSTANT' ? t.queued : null,
              assignedAt: c.type === 'INSTANT' ? c.slot : null,
              assignAttempts: c.type === 'INSTANT' ? 1 : 0,
              startedAt: done ? t.startedAt : null,
              endedAt: done ? t.endedAt : null,
              lastVetActivityAt: done ? t.endedAt : null,
              observation: c.observation,
              whatsappReminder: c.reminder === true,
              cancelledBy: c.status === 'CANCELLED_BY_FARMER' ? farm(c.farm).userId : null,
              createdAt: c.created,
            };
          }),
        );
        await insertNew(
          'consultation_events',
          tx.consultationEvent,
          CONSULTS.flatMap((c) => {
            const t = timesOf(c);
            const farmer = { actorType: 'FARMER', actorId: farm(c.farm).userId };
            const sys = { actorType: 'SYSTEM', actorId: null };
            const vet = { actorType: 'VET', actorId: null };
            const steps: [string | null, string, object, Date][] =
              c.type === 'INSTANT'
                ? [
                    [null, 'PENDING_PAYMENT', farmer, c.created],
                    ['PENDING_PAYMENT', 'WAITING', sys, t.queued],
                    ['WAITING', 'ASSIGNED', vet, c.slot],
                  ]
                : [
                    [null, 'HOLD', farmer, c.created],
                    ...(c.status === 'CANCELLED_BY_FARMER'
                      ? [
                          ['HOLD', 'CANCELLED_BY_FARMER', farmer, plus(c.created, 6)] as [
                            string,
                            string,
                            object,
                            Date,
                          ],
                        ]
                      : ([
                          ['HOLD', 'PENDING_PAYMENT', farmer, plus(c.created, 1)],
                          ['PENDING_PAYMENT', 'BOOKED', sys, plus(c.created, 3)],
                        ] as [string, string, object, Date][])),
                  ];
            if (c.status === 'COMPLETED')
              steps.push(
                [c.type === 'INSTANT' ? 'ASSIGNED' : 'BOOKED', 'IN_PROGRESS', vet, t.startedAt],
                ['IN_PROGRESS', 'COMPLETED', vet, t.endedAt],
              );
            return steps.map(([from, to, actor, when], i) => ({
              id: sid(`cevent:${c.key}:${String(i)}`, when),
              consultationId: consultId(c.key),
              type: from === null ? 'CREATED' : 'STATUS_CHANGED',
              fromStatus: from,
              toStatus: to,
              ...actor,
              createdAt: when,
            }));
          }),
        );
        await insertNew(
          'consultation_consents',
          tx.consultationConsent,
          CONSULTS.filter((c) => c.consent === true).map((c) => ({
            id: sid(`consent:${c.key}`, plus(c.created, 1)),
            consultationId: consultId(c.key),
            type: 'PURCHASES_AND_RX',
            granted: true,
            actorUserId: farm(c.farm).userId,
            createdAt: plus(c.created, 1),
          })),
        );
        await insertNew(
          'consult_attachments',
          tx.consultAttachment,
          CONSULTS.flatMap((c) =>
            c.photos.map((p, i) => {
              const ph = photos.get(p) ?? fail(`photo ${p}`);
              return {
                id: sid(`cattach:${c.key}:${p}`, plus(c.created, 2 + i)),
                consultationId: consultId(c.key),
                kind: 'IMAGE',
                mediaKey: ph.key,
                mime: 'image/webp',
                sizeBytes: ph.size,
                fileName: `IMG_${ymd(Math.floor((c.created.getTime() - BASE_MS) / DAY)).replace(/-/g, '')}_${String(i + 1)}.jpg`,
                uploadedBy: farm(c.farm).userId,
                createdAt: plus(c.created, 2 + i),
              };
            }),
          ),
        );

        // clinical notes, addendum, follow-ups
        const noteId = (k: string) => sid(`note:${k}`, timesOf(consultDef(k)).startedAt);
        await insertNew(
          'vet_clinical_notes',
          tx.clinicalNote,
          CONSULTS.filter((c) => c.note !== undefined).map((c) => {
            const t = timesOf(c);
            const n = c.note ?? fail('note');
            return {
              id: noteId(c.key),
              consultationId: consultId(c.key),
              vetId: vetId(c.vet),
              history: n.history,
              observations: n.observations,
              provisionalDiagnosis: n.diagnosis,
              differentials: n.differentials,
              advice: n.advice,
              finalizedAt: plus(t.endedAt, 3),
              createdAt: t.startedAt,
            };
          }),
        );
        await insertNew('vet_clinical_note_addenda', tx.clinicalNoteAddendum, [
          {
            id: sid('addendum:C6', at(0, '12:30')),
            noteId: noteId('C6'),
            consultationId: consultId('C6'),
            vetId: vetId('V2'),
            text: 'Preliminary post-mortem from the lab shows bursal haemorrhages, which supports Gumboro. Continue supportive care; no live vaccine for 10 days.',
            createdAt: at(0, '12:30'),
          },
        ]);
        const fu = (k: string, type: string, status: string, extra: object) => {
          const c = consultDef(k);
          return {
            id: sid(`followup:${k}`, plus(timesOf(c).endedAt, 2)),
            consultationId: consultId(k),
            farmId: farm(c.farm).id,
            vetId: vetId(c.vet),
            type,
            status,
            createdAt: plus(timesOf(c).endedAt, 2),
            ...extra,
          };
        };
        await insertNew('vet_follow_ups', tx.followUp, [
          fu('C1', 'LAB', 'DONE', {
            prevStatus: 'CONFIRMED',
            labTestName: 'Antibiotic sensitivity test (E. coli)',
            dueDate: date(-8),
            decidedAt: at(-5, '17:00'),
          }),
          fu('C2', 'REVIEW_CONSULT', 'CONDITIONAL', {
            dueDate: date(4),
            condition: 'If egg production stays below 80% after 10 days',
          }),
          fu('C3', 'FIELD_VISIT', 'CONDITIONAL', {
            condition: 'If yellow cheesy lesions appear in the mouth or throat (wet pox)',
          }),
          fu('C5', 'REVIEW_CONSULT', 'CONFIRMED', {
            prevStatus: 'CONDITIONAL',
            dueDate: date(3),
            note: 'Review after two weeks of liver support',
            decidedAt: at(-1, '18:20'),
          }),
          fu('C6', 'LAB', 'CONFIRMED', {
            prevStatus: 'CONDITIONAL',
            dueDate: date(-1),
            labTestName: 'Post-mortem examination',
            decidedAt: plus(timesOf(consultDef('C6')).endedAt, 3),
          }),
          fu('C7', 'FIELD_VISIT', 'NOT_NEEDED', {
            prevStatus: 'CONDITIONAL',
            note: 'Referred to the local government veterinary dispensary for ND vaccination',
            decidedAt: plus(timesOf(consultDef('C7')).endedAt, 4),
          }),
        ]);

        // prescriptions: insert as DRAFT with flocks + items, then issue (signed) like the service does
        const issueOf = (r: RxDef) => plus(timesOf(consultDef(r.consult)).endedAt, 2);
        const issueDay = (r: RxDef) => Math.floor((issueOf(r).getTime() - BASE_MS) / DAY);
        const rxId = (k: string) =>
          sid(`rx:${k}`, issueOf(RXS.find((r) => r.key === k) ?? fail(`rx ${k}`)));
        const rxDef = (k: string) => RXS.find((r) => r.key === k) ?? fail(`rx ${k}`);
        const built = RXS.map((r) => {
          const c = consultDef(r.consult);
          const f = flockDef(c.flock);
          const d = issueDay(r);
          const strength = countAt(f, d);
          const flock = {
            id: sid(`rxflock:${r.key}`, issueOf(r)),
            rxId: rxId(r.key),
            shedId: shedId(f.shed),
            flockId: flockId(f.key),
            shedName: SHEDS.find((s) => s.key === f.shed)?.name ?? '',
            birdType: f.birdType,
            ageDays: ageAt(f, d),
            strengthSnapshot: strength,
            affectedCount: strength,
            createdAt: issueOf(r),
          };
          const items = r.lines.map((l, i) => {
            const p = variant(l.v);
            const q = computeQuantity({
              doseUnit: l.doseUnit,
              dose: l.dose,
              frequency: l.frequency,
              durationDays: l.days,
              treatedBirds: strength,
              avgWeightKg: f.weight === undefined ? null : Number(f.weight[0]),
              waterLitresPerDay: l.water ?? null,
              feedKgPerDay: l.feed ?? null,
              product: { packUnit: p.packUnit, ingredients: [] },
            });
            const qty =
              l.override !== undefined
                ? l.override[0].toFixed(3)
                : q.ok
                  ? q.qty
                  : fail(`quantity of ${r.key} line ${String(i + 1)}`);
            const formula =
              l.override !== undefined
                ? `Stated by the vet: ${qty} ${p.packUnit.toLowerCase()}${q.ok ? ` (formula: ${q.qty})` : ''}`
                : q.ok
                  ? q.formula
                  : '';
            return {
              id: sid(`rxitem:${r.key}:${String(i + 1)}`, issueOf(r)),
              rxId: rxId(r.key),
              lineNo: i + 1,
              variantId: p.variantId,
              productId: p.productId,
              productName: `${p.product}${p.variant === '' ? '' : ` ${p.variant}`}`.slice(0, 200),
              manufacturerName: p.manufacturer,
              activeText: p.genericName ?? p.product,
              molecules: [] as string[],
              imageUrl: p.image,
              packSize: p.packSize,
              packUnit: p.packUnit,
              isAntimicrobial: p.isAntimicrobial,
              dose: l.dose.toFixed(3),
              doseUnit: l.doseUnit,
              route: l.route,
              frequency: l.frequency,
              timesPerDay: timesPerDayOf(l.frequency),
              durationDays: l.days,
              calcInputs: {
                treatedBirds: strength,
                avgWeightKg: f.weight === undefined ? null : Number(f.weight[0]),
                waterLitresPerDay: l.water ?? null,
                feedKgPerDay: l.feed ?? null,
                ...(q.ok ? q.calc : {}),
              },
              formulaText: formula.slice(0, 500),
              prescribedQty: qty,
              labelEggDays: p.egg,
              labelMeatDays: p.meat,
              withdrawalEggDays: l.egg,
              withdrawalMeatDays: l.meat,
              overrideReason: l.override?.[1] ?? null,
              instructions: l.instructions,
            };
          });
          return { r, c, f, flock, items };
        });
        const newRx = await insertNew(
          'vet_prescriptions',
          tx.prescription,
          built.map(({ r, c, items }) => ({
            id: rxId(r.key),
            farmId: farm(c.farm).id,
            farmerUserId: farm(c.farm).userId,
            vetId: vetId(c.vet),
            consultationId: consultId(c.key),
            source: 'PANEL',
            provisionalDiagnosis: r.diagnosis,
            isAntimicrobial: items.some((i) => i.isAntimicrobial),
            notes: r.notes,
            validDays: r.validDays,
            status: 'DRAFT',
            repeatConfig: r.repeat,
            createdBy: ADMIN,
            createdAt: plus(issueOf(r), -6),
          })),
        );
        const fresh = built.filter((b) => newRx.has(rxId(b.r.key)));
        await insertNew(
          'vet_prescription_flocks',
          tx.prescriptionFlock,
          fresh.map((b) => b.flock),
        );
        await insertNew(
          'vet_rx_items',
          tx.rxItem,
          fresh.flatMap((b) => b.items),
        );
        const rxNos = await numbers(
          'RX',
          tx.prescription,
          'rxNo',
          fresh.map((b) => rxId(b.r.key)).sort(),
        );
        for (const b of fresh) {
          const vet = VETS.find((v) => v.key === b.c.vet) ?? fail('vet');
          const rxNo = rxNos.get(rxId(b.r.key)) ?? fail('rxNo');
          const validTill = ymd(issueDay(b.r) + b.r.validDays);
          const payload = signedPayloadOf({
            rxNo,
            farmId: farm(b.c.farm).id,
            vetId: vetId(vet.key),
            vetRegistration: { council: COUNCIL, no: vet.regNo },
            consultationId: consultId(b.c.key),
            issuedAt: issueOf(b.r),
            validTill,
            provisionalDiagnosis: b.r.diagnosis,
            isAntimicrobial: b.items.some((i) => i.isAntimicrobial),
            flocks: [
              {
                flockId: b.flock.flockId,
                shedName: b.flock.shedName,
                birdType: b.flock.birdType,
                strengthSnapshot: b.flock.strengthSnapshot,
                affectedCount: b.flock.affectedCount,
              },
            ],
            items: b.items.map((i) => ({
              lineNo: i.lineNo,
              variantId: i.variantId,
              productName: i.productName,
              activeText: i.activeText,
              dose: i.dose,
              doseUnit: i.doseUnit,
              route: i.route,
              frequency: i.frequency,
              durationDays: i.durationDays,
              prescribedQty: i.prescribedQty,
              packUnit: i.packUnit,
              withdrawalEggDays: i.withdrawalEggDays,
              withdrawalMeatDays: i.withdrawalMeatDays,
            })),
          });
          const sig = signer.sign(payload);
          await tx.prescription.update({
            where: { id: rxId(b.r.key) },
            data: {
              status: 'ACTIVE',
              prevStatus: 'DRAFT',
              rxNo,
              issuedAt: issueOf(b.r),
              validTill: new Date(`${validTill}T00:00:00Z`),
              signatureHash: sig.hash,
              signKid: sig.kid,
              signedPayload: payload,
              version: { increment: 1 },
            },
          });
          if (b.r.expired === true)
            await tx.prescription.update({
              where: { id: rxId(b.r.key) },
              data: {
                status: 'EXPIRED',
                prevStatus: 'ACTIVE',
                statusReason: 'Validity ended',
                version: { increment: 1 },
              },
            });
        }
        const rxNoOf = async (k: string) =>
          (await tx.prescription.findUnique({ where: { id: rxId(k) }, select: { rxNo: true } }))
            ?.rxNo ?? fail(`rxNo ${k}`);
        await insertNew(
          'vet_share_tokens',
          tx.shareToken,
          built.map(({ r }) => ({
            id: sid(`token:${r.key}`, issueOf(r)),
            kind: 'RX',
            targetId: rxId(r.key),
            scope: { qr: true },
            createdBy: ADMIN,
            expiresAt: new Date(
              Date.parse(`${ymd(issueDay(r) + r.validDays)}T00:00:00Z`) + 365 * DAY,
            ),
            createdAt: issueOf(r),
          })),
        );
        await insertNew('vet_rx_outcomes', tx.rxOutcome, [
          {
            id: sid('outcome:R1', at(-4, '18:00')),
            rxId: rxId('R1'),
            initialAssessment: 'Rales in about 10% of birds, mortality 11/day.',
            recoveryRatePct: '92.50',
            mortalityStoppedDay: 4,
            waterIntakePct: '96.00',
            notes:
              'Mortality back to 2 to 4 a day by day 4; sensitivity report confirmed enrofloxacin.',
            updatedBy: ADMIN,
            createdAt: at(-4, '18:00'),
          },
          {
            id: sid('outcome:R4', at(-5, '11:00')),
            rxId: rxId('R4'),
            initialAssessment: 'Feed intake down 8%, pale combs.',
            recoveryRatePct: '100.00',
            waterIntakePct: '102.00',
            notes: 'Feed intake normal after 4 days.',
            clearanceCertifiedOn: date(-6),
            clearanceText: 'No withdrawal period; eggs and birds cleared for sale.',
            updatedBy: ADMIN,
            createdAt: at(-5, '11:00'),
          },
        ]);
        await insertNew(
          'vet_rx_dispenses',
          tx.rxDispense,
          [
            { key: 'R1', line: 0, packs: 1, reason: 'CART_EXPIRED', mins: 30 },
            { key: 'R3', line: 0, packs: 3, reason: 'REMOVED_FROM_CART', mins: 12 },
          ].map((d) => {
            const b = built.find((x) => x.r.key === d.key) ?? fail('rx');
            const item = b.items[d.line] ?? fail('item');
            const created = plus(issueOf(b.r), 5);
            const qty = (Number(item.packSize) * d.packs).toFixed(3);
            return {
              id: sid(`dispense:${d.key}`, created),
              checkoutRef: uuidv5(`${farm(b.c.farm).userId}:seed-cart-${d.key}`, CHECKOUT_NS),
              rxId: rxId(d.key),
              rxItemId: item.id,
              variantId: item.variantId,
              packs: d.packs,
              packSize: item.packSize,
              qty,
              capAtCheckout: item.prescribedQty,
              expiresAt: plus(created, d.mins),
              status: 'RELEASED',
              prevStatus: 'RESERVED',
              statusReason: d.reason,
              createdAt: created,
            };
          }),
        );
        const r2 = built.find((b) => b.r.key === 'R2') ?? fail('R2');
        const r2Day = issueDay(r2.r);
        await insertNew('vet_repeat_plans', tx.repeatPlan, [
          {
            id: sid('plan:R2', issueOf(r2.r)),
            rxId: rxId('R2'),
            farmId: farm(r2.c.farm).id,
            farmerUserId: farm(r2.c.farm).userId,
            vetId: vetId(r2.c.vet),
            everyDays: 30,
            totalCycles: 3,
            startsOn: date(r2Day),
            endsOn: date(r2Day + 60),
            status: 'ACTIVE',
            createdAt: issueOf(r2.r),
          },
        ]);
        await insertNew(
          'vet_repeat_cycles',
          tx.repeatCycle,
          [1, 2, 3].map((n) => {
            const id = sid(`cycle:R2:${String(n)}`, issueOf(r2.r));
            const due = r2Day + 30 * (n - 1);
            const past = due + 1 <= 0;
            return {
              id,
              planId: sid('plan:R2', issueOf(r2.r)),
              cycleNo: n,
              dueOn: date(due),
              cutoffAt: at(due + 1, '00:00'),
              checkoutRef: uuidv5(`${farm(r2.c.farm).userId}:direct:cycle-${id}`, CHECKOUT_NS),
              status: past ? 'SKIPPED' : 'SCHEDULED',
              prevStatus: past ? 'SCHEDULED' : null,
              promptedAt: past ? at(due, '08:00') : null,
              createdAt: issueOf(r2.r),
            };
          }),
        );
        const courses = await Promise.all(
          built.flatMap((b) =>
            b.items.map(async (i) => ({
              farmer: farm(b.c.farm).userId,
              start: issueDay(b.r),
              dosingDays: i.frequency === 'ONCE' ? 1 : i.durationDays,
              row: {
                id: sid(`course:${b.r.key}:${String(i.lineNo)}`, issueOf(b.r)),
                rxId: rxId(b.r.key),
                rxItemId: i.id,
                rxNo: await rxNoOf(b.r.key),
                farmId: farm(b.c.farm).id,
                shedId: b.flock.shedId,
                flockId: b.flock.flockId,
                shedName: b.flock.shedName,
                birdType: b.flock.birdType,
                birdCount: b.flock.affectedCount,
                productName: i.productName,
                plannedStart: date(issueDay(b.r)),
                startedOn: date(issueDay(b.r)),
                durationDays: i.durationDays,
                eggDays: i.withdrawalEggDays,
                meatDays: i.withdrawalMeatDays,
                clearanceLoggedAt: b.r.key === 'R4' ? at(-6, '09:00') : null,
                clearanceLoggedBy: b.r.key === 'R4' ? farm(b.c.farm).userId : null,
                clearanceNote: b.r.key === 'R4' ? 'Course finished, no withdrawal' : null,
                createdAt: issueOf(b.r),
              },
            })),
          ),
        );
        const newCourses = await insertNew(
          'vet_withdrawal_courses',
          tx.withdrawalCourse,
          courses.map((c) => c.row),
        );
        await insertNew(
          'vet_dose_logs',
          tx.doseLog,
          courses
            .filter((c) => newCourses.has(c.row.id))
            .flatMap((c) =>
              Array.from({ length: c.dosingDays }, (_, k) => c.start + k)
                .filter((d) => d <= 0)
                .map((d) => ({
                  id: sid(`dose:${c.row.id}:${String(d)}`, at(d, '08:30')),
                  courseId: c.row.id,
                  date: date(d),
                  loggedBy: c.farmer,
                  createdAt: at(d, '08:30'),
                })),
            ),
        );

        // chat
        const convId = (farmK: FarmKey, vetK: string) =>
          sid(
            `conv:${farmK}:${vetK}`,
            consultDef(
              CHATS.find((x) => x.farm === farmK && x.vet === vetK)
                ?.items.map((i) => ('consult' in i ? i.consult : null))
                .find((x) => x !== null) ?? 'C1',
            ).created,
          );
        const messages: object[] = [];
        const attachments: object[] = [];
        const convs: object[] = [];
        const parts: object[] = [];
        for (const ch of CHATS) {
          const id = convId(ch.farm, ch.vet);
          const farmer = farm(ch.farm).userId;
          let seq = 0;
          let last = new Date(0);
          for (const item of ch.items) {
            seq += 1;
            if ('card' in item && item.card === 'CONSULT_BOOKED') {
              const c = consultDef(item.consult);
              const when = c.type === 'INSTANT' ? c.slot : plus(c.created, 3);
              last = when;
              messages.push({
                id: sid(`msg:${id}:${String(seq)}`, when),
                conversationId: id,
                seq,
                kind: 'SYSTEM_CARD',
                cardType: 'CONSULT_BOOKED',
                card: {
                  consultationId: consultId(c.key),
                  consultNo: consultNos.get(consultId(c.key)),
                  bookingType: c.type,
                  mode: c.mode,
                  slotStart: c.slot.toISOString(),
                },
                consultationId: consultId(c.key),
                createdAt: when,
              });
            } else if ('card' in item) {
              const r = rxDef(item.rx);
              const b = built.find((x) => x.r.key === r.key) ?? fail('rx');
              const when = issueOf(r);
              last = when;
              const dates = safeDates(ymd(issueDay(r)), b.items);
              messages.push({
                id: sid(`msg:${id}:${String(seq)}`, when),
                conversationId: id,
                seq,
                kind: 'SYSTEM_CARD',
                cardType: 'RX_ISSUED',
                card: {
                  rxId: rxId(r.key),
                  rxNo: await rxNoOf(r.key),
                  itemCount: b.items.length,
                  eggsSafeOn: dates.eggsSafeOn,
                  meatSafeOn: dates.meatSafeOn,
                },
                consultationId: consultId(r.consult),
                createdAt: when,
              });
            } else {
              last = item.at;
              const mid = sid(`msg:${id}:${String(seq)}`, item.at);
              messages.push({
                id: mid,
                conversationId: id,
                seq,
                senderUserId: farmer,
                senderRole: 'FARMER',
                kind: item.photo === undefined ? 'TEXT' : 'MEDIA',
                body: item.text,
                clientMessageId: sid(`client:${mid}`, item.at),
                createdAt: item.at,
              });
              if (item.photo !== undefined) {
                const ph = photos.get(item.photo) ?? fail('photo');
                attachments.push({
                  id: sid(`mattach:${mid}`, item.at),
                  messageId: mid,
                  conversationId: id,
                  kind: 'IMAGE',
                  mediaKey: ph.key,
                  mime: 'image/webp',
                  sizeBytes: ph.size,
                  fileName: `IMG_${ymd(Math.floor((item.at.getTime() - BASE_MS) / DAY)).replace(/-/g, '')}.jpg`,
                  createdAt: item.at,
                });
              }
            }
          }
          convs.push({
            id,
            farmId: farm(ch.farm).id,
            vetId: vetId(ch.vet),
            lastSeq: seq,
            lastMessageAt: last,
            createdAt: (
              messages.find((x) => (x as { conversationId: string }).conversationId === id) as {
                createdAt: Date;
              }
            ).createdAt,
          });
          parts.push({
            id: sid(`part:${id}`),
            conversationId: id,
            userId: farmer,
            role: 'FARMER',
            lastDeliveredSeq: seq,
            lastReadSeq: seq,
          });
        }
        const newConvs = await insertNew(
          'vet_conversations',
          tx.conversation,
          convs as { id: string }[],
        );
        await insertNew(
          'vet_conversation_participants',
          tx.conversationParticipant,
          (parts as { id: string; conversationId: string }[]).filter((p) =>
            newConvs.has(p.conversationId),
          ),
        );
        await insertNew(
          'vet_chat_messages',
          tx.chatMessage,
          (messages as { id: string; conversationId: string }[]).filter((x) =>
            newConvs.has(x.conversationId),
          ),
        );
        await insertNew(
          'vet_chat_attachments',
          tx.chatAttachment,
          (attachments as { id: string; conversationId: string }[]).filter((x) =>
            newConvs.has(x.conversationId),
          ),
        );

        // labs
        const labId = sid('lab:eluru', at(-60, '10:00'));
        await insertNew('vet_labs', tx.lab, [
          {
            id: labId,
            name: LAB.name,
            address: LAB.address,
            nodeIds: [NODE],
            createdAt: at(-60, '10:00'),
          },
        ]);
        await insertSkip(
          'vet_lab_test_categories',
          tx.labTestCategory,
          CATEGORIES.map(([code, name, sortOrder]) => ({
            id: sid(`labcat:${code}`),
            code,
            name,
            sortOrder,
          })),
        );
        const cats = new Map(
          (
            await tx.labTestCategory.findMany({
              where: { code: { in: CATEGORIES.map((c) => c[0]) } },
              select: { id: true, code: true, name: true },
            })
          ).map((c) => [c.code, c]),
        );
        const testId = (k: string) => sid(`labtest:${k}`, at(-60, '10:05'));
        const testDef = (k: string) => TESTS.find((t) => t.key === k) ?? fail(`test ${k}`);
        await insertNew(
          'vet_lab_tests',
          tx.labTest,
          TESTS.map((t) => ({
            id: testId(t.key),
            labId,
            categoryId: cats.get(t.cat)?.id ?? fail(`category ${t.cat}`),
            name: t.name,
            sampleType: t.sample,
            price: t.price,
            tatDays: t.tat,
            sampleGuide: t.guide,
            pickupInstructions:
              'Keep samples in the shade; the agent brings an ice box and labels.',
            timelineSteps: STEPS,
            resultTemplate: t.template,
            resultConfig: t.config ?? undefined,
            createdAt: at(-60, '10:05'),
          })),
        );
        const slotId = (k: string) => sid(`labslot:${k}`, at(-20, '10:00'));
        const holds = (k: string) =>
          LABS.filter((l) => l.slot === k && l.status !== 'CANCELLED').length;
        await insertNew(
          'vet_lab_pickup_slots',
          tx.labPickupSlot,
          SLOTS.map(([k, s, e, terr, cap]) => ({
            id: slotId(k),
            labId,
            territoryCode: terr,
            startsAt: s,
            endsAt: e,
            capacity: cap,
            booked: holds(k),
            createdAt: at(-20, '10:00'),
          })),
        );
        const bookingId = (k: string) =>
          sid(`labbooking:${k}`, (LABS.find((l) => l.key === k) ?? fail(k)).created);
        const bookingNos = await numbers(
          'LT',
          tx.labBooking,
          'bookingNo',
          LABS.map((l) => bookingId(l.key)),
        );
        const STATUS_TIME = {
          SAMPLE_COLLECTED: 'collected',
          AT_LAB: 'atLab',
          TESTING: 'testing',
          RESULT_READY: 'ready',
          COMPLETED: 'viewed',
        } as const;
        await insertNew(
          'vet_lab_bookings',
          tx.labBooking,
          LABS.map((l) => {
            const f = flockDef(l.flock);
            const c = l.consult === undefined ? undefined : consultDef(l.consult);
            const amount = l.tests.reduce((s, t) => s + Number(testDef(t).price), 0).toFixed(2);
            const paid = l.status !== 'CANCELLED';
            return {
              id: bookingId(l.key),
              bookingNo: bookingNos.get(bookingId(l.key)) ?? fail('bookingNo'),
              farmId: farm(l.farm).id,
              farmerUserId: farm(l.farm).userId,
              shedId: shedId(f.shed),
              flockId: flockId(f.key),
              shedName: SHEDS.find((s) => s.key === f.shed)?.name ?? '',
              birdType: f.birdType,
              labId,
              labName: LAB.name,
              pickupSlotId: slotId(l.slot),
              requestedBy: 'FARMER',
              requestedByUserId: farm(l.farm).userId,
              vetId: c === undefined ? null : vetId(c.vet),
              consultationId: c === undefined ? null : consultId(c.key),
              note: l.note,
              amount,
              status: l.status,
              prevStatus: {
                COMPLETED: 'RESULT_READY',
                TESTING: 'AT_LAB',
                PICKUP_SCHEDULED: 'PENDING_PAYMENT',
                CANCELLED: 'PENDING_PAYMENT',
              }[l.status],
              statusReason:
                l.status === 'CANCELLED' ? 'Cancelled by the farmer: birds recovered' : null,
              accessionNo: l.accession ?? null,
              paymentExpiresAt: plus(l.created, 10),
              slotReleasedAt: l.status === 'CANCELLED' ? plus(l.created, 4) : null,
              kitDispatchedAt: l.times.kit ?? null,
              scheduledAt: paid ? plus(l.created, 2) : null,
              collectedAt: l.times.collected ?? null,
              atLabAt: l.times.atLab ?? null,
              testingAt: l.times.testing ?? null,
              resultReadyAt: l.times.ready ?? null,
              resultViewedAt: l.times.viewed ?? null,
              createdAt: l.created,
            };
          }),
        );
        const itemId = (lk: string, tk: string) =>
          sid(`labitem:${lk}:${tk}`, (LABS.find((l) => l.key === lk) ?? fail(lk)).created);
        await insertNew(
          'vet_lab_booking_items',
          tx.labBookingItem,
          LABS.flatMap((l) =>
            l.tests.map((tk) => {
              const t = testDef(tk);
              return {
                id: itemId(l.key, tk),
                bookingId: bookingId(l.key),
                testId: testId(tk),
                testName: t.name,
                categoryName: cats.get(t.cat)?.name ?? t.cat,
                sampleType: t.sample,
                price: t.price,
                tatDays: t.tat,
                resultTemplate: t.template,
                resultConfig: t.config ?? undefined,
              };
            }),
          ),
        );
        await insertNew(
          'vet_lab_results',
          tx.labResult,
          LABS.flatMap((l) =>
            (l.results ?? []).map((r) => ({
              id: sid(`labresult:${l.key}:${r.test}`, r.at),
              bookingId: bookingId(l.key),
              itemId: itemId(l.key, r.test),
              status: r.released ? 'RELEASED' : 'ENTERED',
              data: r.data,
              remarks: r.remarks,
              enteredBy: ADMIN,
              enteredAt: r.at,
              releasedBy: r.released ? APPROVER : null,
              releasedAt: r.released ? plus(r.at, 25) : null,
            })),
          ),
        );
        await insertNew(
          'vet_lab_events',
          tx.labEvent,
          LABS.flatMap((l) => {
            const farmer = farm(l.farm).userId;
            const ev: [string, string | null, Date][] = [['BOOKED', farmer, l.created]];
            if (l.status === 'CANCELLED') ev.push(['CANCELLED', farmer, plus(l.created, 4)]);
            else
              ev.push(
                ['PAID', null, plus(l.created, 2)],
                ['PICKUP_SCHEDULED', null, plus(l.created, 2)],
              );
            if (l.times.kit !== undefined) ev.push(['KIT_DISPATCHED', ADMIN, l.times.kit]);
            for (const [status, key] of Object.entries(STATUS_TIME)) {
              const t = l.times[key];
              if (t !== undefined) ev.push([status, status === 'COMPLETED' ? farmer : ADMIN, t]);
            }
            for (const r of l.results ?? []) {
              ev.push(['RESULT_ENTERED', ADMIN, r.at]);
              if (r.released) ev.push(['RESULT_RELEASED', APPROVER, plus(r.at, 25)]);
            }
            return ev
              .sort((a, b) => a[2].getTime() - b[2].getTime())
              .map(([type, actor, when], i) => ({
                id: sid(`labevent:${l.key}:${String(i)}`, when),
                bookingId: bookingId(l.key),
                type,
                actorUserId: actor,
                createdAt: when,
              }));
          }),
        );

        // reviews + favourites
        const reviewer = (k: FarmKey) => {
          const parts = (farm(k).fullName ?? '').trim().split(/\s+/).filter(Boolean);
          return parts.length === 0
            ? 'FarmX farmer'
            : `${parts[0] ?? ''}${parts.length > 1 ? ` ${(parts.at(-1) ?? '').charAt(0).toUpperCase()}.` : ''}`.slice(
                0,
                60,
              );
        };
        await insertNew(
          'vet_reviews',
          tx.vetReview,
          CONSULTS.filter((c) => c.review !== undefined).map((c) => {
            const [rating, tags, comment, d] = c.review ?? fail('review');
            const when = at(d ?? 0, '09:30');
            return {
              id: sid(`review:${c.key}`, when),
              consultationId: consultId(c.key),
              vetId: vetId(c.vet),
              farmId: farm(c.farm).id,
              farmerUserId: farm(c.farm).userId,
              reviewerName: reviewer(c.farm),
              rating,
              tags,
              comment: comment ?? null,
              createdAt: when,
            };
          }),
        );
        await insertSkip(
          'vet_favorites',
          tx.vetFavorite,
          (
            [
              ['F1', 'V1'],
              ['F1', 'V6'],
              ['F1', 'V7'],
              ['F2', 'V1'],
              ['F2', 'V2'],
              ['F4', 'V5'],
              ['F5', 'V7'],
            ] as [FarmKey, string][]
          ).map(([f, v]) => ({ userId: farm(f).userId, vetId: vetId(v) })),
        );

        if (DRY) throw new DryRunRollback();
      },
      { timeout: 300_000, maxWait: 30_000 },
    );
  } catch (e) {
    if (!(e instanceof DryRunRollback)) throw e;
  }

  // 4. verify (after commit)
  const problems: string[] = [];
  if (!DRY) {
    const vetIds = VETS.map((v) => vetId(v.key));
    const rxRows = await db.prescription.findMany({
      where: { vetId: { in: vetIds } },
      select: { rxNo: true, signedPayload: true, signKid: true, signatureHash: true, status: true },
    });
    for (const r of rxRows)
      if (
        r.signKid === null ||
        r.signatureHash === null ||
        !signer.verify(r.signedPayload, r.signKid, r.signatureHash)
      )
        problems.push(`signature of ${r.rxNo ?? '?'} does not verify`);
    const ledger = await db.$queryRaw<{ id: string }[]>`
      SELECT f."id" FROM "vet_flocks" f
      WHERE f."id" = ANY(${FLOCKS.map((x) => sid(`flock:${x.key}`, at(x.placed, '08:30')))}::uuid[])
        AND f."currentCount" <> f."initialStrength" + COALESCE((SELECT SUM(a."delta") FROM "vet_flock_adjustments" a WHERE a."flockId" = f."id"), 0)`;
    for (const l of ledger) problems.push(`flock ${l.id}: currentCount does not match its ledger`);
    const ratings = await db.$queryRaw<{ id: string }[]>`
      SELECT v."id" FROM "vets" v
      CROSS JOIN LATERAL (SELECT COALESCE(SUM(r."rating"), 0)::int AS s, COUNT(*)::int AS n
        FROM "vet_reviews" r WHERE r."vetId" = v."id" AND r."hiddenAt" IS NULL) t
      WHERE v."id" = ANY(${vetIds}::uuid[]) AND (v."ratingSum" <> t.s OR v."ratingCount" <> t.n)`;
    for (const r of ratings) problems.push(`vet ${r.id}: rating totals differ from reviews`);
    const seqs = await db.$queryRaw<{ id: string }[]>`
      SELECT c."id" FROM "vet_conversations" c WHERE c."vetId" = ANY(${vetIds}::uuid[])
        AND c."lastSeq" <> (SELECT COALESCE(MAX(m."seq"), 0) FROM "vet_chat_messages" m WHERE m."conversationId" = c."id")`;
    for (const s of seqs) problems.push(`conversation ${s.id}: lastSeq differs from messages`);
    // files: public objects readable anonymously; private ones exist but are refused anonymously
    const publicKeys = [...photoUrls.values()].flatMap((u) => [
      u,
      u.replace(/-t\.webp$/, '-t200.webp'),
    ]);
    const productImages = [
      ...new Set((Object.keys(VARIANTS) as VariantKey[]).map((k) => variant(k).image ?? '')),
    ];
    for (const url of [...publicKeys, ...productImages]) {
      const res = await fetch(url, { method: 'HEAD' });
      if (res.status !== 200 || !(res.headers.get('content-type') ?? '').startsWith('image/'))
        problems.push(
          `public ${url}: HTTP ${String(res.status)} ${res.headers.get('content-type') ?? ''}`,
        );
    }
    const privateKeys = [
      ...[...vetDocs.values(), ...appDocs.values()].flatMap((d) => [d.cert.key, d.edu.key]),
      ...[...photos.values()].map((p) => p.key),
    ];
    for (const key of privateKeys) {
      if ((await headSize(key)) === null) problems.push(`private ${key}: missing`);
      const res = await fetch(publicUrl(key), { method: 'HEAD' });
      if (res.status !== 403)
        problems.push(`private ${key}: anonymous HEAD gave ${String(res.status)} (expected 403)`);
    }
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        mode: DRY ? 'dry-run (rolled back, nothing uploaded)' : 'committed',
        rows: counts,
        files: {
          uploaded: assets.uploaded.length,
          alreadyThere: assets.kept.length,
          uploadedKeys: assets.uploaded,
        },
        photoCredits: Object.values(PHOTOS).map(
          ([file, licence]) => `${commonsPage(file)} (${licence})`,
        ),
        preview: DRY ? PREVIEW : undefined,
        problems,
      },
      null,
      1,
    )}\n`,
  );
  if (problems.length > 0) process.exitCode = 1;
}

try {
  await main();
} finally {
  await closeDatabase();
}
