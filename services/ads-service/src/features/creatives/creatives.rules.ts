import type { PricedCode } from '../placements/index.js';

/**
 * Creative rules (D-73, guide rules 10–15): placement sizes, the eight automated prechecks and the
 * review codes. Pure functions; the service feeds them the stored creative, the review words and
 * the product.
 */

/** Return codes a content reviewer or the Clinical Lead picks (the guide's CV list). */
export const RETURN_CODES = {
  'CV-01': 'Image size does not match the placement',
  'CV-02': 'File too large or motion too long',
  'CV-03': 'Text density above 20%',
  'CV-04': 'Banned word',
  'CV-05': 'Typed price (the live price chip shows the price)',
  'CV-06': 'Prohibited claim',
  'CV-07': 'Claim beyond the approved label',
  'CV-08': 'Product or pack does not match the booking',
  'CV-09': 'Logo or brand kit misused',
  'CV-10': 'Text unreadable or image quality poor',
  'CV-11': 'Linked offer missing or expired',
  'CV-12': 'Misleading or unsafe content',
} as const;

/** Reject codes: the authoriser's (AU-) plus every content code. */
export const REJECT_CODES = {
  'AU-01': 'KYC not verified',
  'AU-02': 'Licence missing or expired',
  'AU-03': 'Product not allowed for this advertiser',
  'AU-04': 'Not allowed on FarmX (policy)',
  ...RETURN_CODES,
} as const;

export type ReturnCode = keyof typeof RETURN_CODES;

export const LIMITS = {
  imageMaxBytes: 500 * 1024,
  videoMaxBytes: 2 * 1024 * 1024,
  videoMaxSeconds: 10,
  /** Share of the canvas covered by text boxes. */
  textDensityMax: 0.2,
} as const;

/**
 * Pixel size of the image per placement (2× the drawn size). A video needs the same shape and at
 * least half that size (media-service transcodes to ≤ 1080p). P3 is the catalogue product card:
 * no upload, the app draws it from the product.
 */
export const PLACEMENT_SIZES: Record<
  PricedCode,
  { width: number; height: number; video: boolean } | null
> = {
  P1_HOME_HERO: { width: 2400, height: 1200, video: true },
  P2_CATEGORY_BANNER: { width: 2400, height: 600, video: true },
  P3_SPONSORED_PRODUCT: null,
  P4_FEED_CARD: { width: 1200, height: 1500, video: true },
  P5_INTERSTITIAL: { width: 1080, height: 1920, video: true },
  P6_CLEARANCE: { width: 2400, height: 600, video: false },
};

export const CTAS = ['VIEW_PRODUCT', 'SHOP_NOW', 'BOOK_A_CALL', 'SEE_OFFER'] as const;
export type Cta = (typeof CTAS)[number];

export const TEMPLATES = [
  {
    code: 'HERO_PRODUCT',
    name: 'Hero product',
    description: 'Product photo with one clear claim in approved label words.',
    textBoxes: [{ x: 0.05, y: 0.12, w: 0.45, h: 0.2 }],
    ctas: ['VIEW_PRODUCT', 'SHOP_NOW'],
  },
  {
    code: 'COLD_CHAIN_VACCINE',
    name: 'Cold-chain vaccine',
    description: 'Vaccine with the 2–8 °C cold-chain badge.',
    textBoxes: [{ x: 0.05, y: 0.1, w: 0.4, h: 0.18 }],
    ctas: ['VIEW_PRODUCT'],
  },
  {
    code: 'NEW_PACK_SIZE',
    name: 'New pack size',
    description: 'Announces a new pack; the app draws the pack and its live price.',
    textBoxes: [{ x: 0.06, y: 0.15, w: 0.4, h: 0.16 }],
    ctas: ['VIEW_PRODUCT', 'SHOP_NOW'],
  },
  {
    code: 'TIER_PRICE',
    name: 'Tier price staircase',
    description: 'Volume tiers from the live price list (never typed).',
    textBoxes: [{ x: 0.05, y: 0.08, w: 0.5, h: 0.14 }],
    ctas: ['SHOP_NOW'],
  },
  {
    code: 'BOOK_A_CALL',
    name: 'Talk to an expert',
    description: 'Sales-call objective: the button opens Book a Sales Call.',
    textBoxes: [{ x: 0.05, y: 0.12, w: 0.45, h: 0.18 }],
    ctas: ['BOOK_A_CALL'],
  },
] as const;

export interface TextBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Layers {
  headline: string;
  subline?: string | null;
  cta: Cta;
  textBoxes: TextBox[];
}

export interface Rendition {
  url: string;
  key: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  durationSeconds?: number;
  poster?: { url: string; width: number; height: number; bytes: number };
}

export interface ReviewTerm {
  kind: 'BANNED_WORD' | 'PROHIBITED_CLAIM' | 'DISEASE_TERM';
  term: string;
  suggestion: string | null;
}

export type CheckName =
  | 'RESOLUTION'
  | 'FILE_SIZE_LENGTH'
  | 'TEXT_DENSITY'
  | 'BANNED_WORDS'
  | 'PRICE_CONSISTENCY'
  | 'RX_FLAG'
  | 'LINKED_OFFER_EXPIRY'
  | 'PROHIBITED_CLAIMS';

export interface CheckResult {
  check: CheckName;
  passed: boolean;
  code: ReturnCode | null;
  /** What to change (failing checks only). */
  fix: string | null;
  detail: string | null;
  matches?: { term: string; suggestion: string | null }[];
}

export interface PrecheckInput {
  format: 'IMAGE' | 'VIDEO';
  layers: Layers;
  renditions: Partial<Record<PricedCode, Rendition>>;
  terms: readonly ReviewTerm[];
  /** The advertised product; null for brand awareness. */
  product: { rx: boolean } | null;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Review words found in the text (lower case, word boundaries; "100% safe" works too). */
export const findTerms = (
  text: string,
  terms: readonly ReviewTerm[],
  kind: ReviewTerm['kind'],
): { term: string; suggestion: string | null }[] => {
  const hay = text.toLowerCase();
  return terms
    .filter((t) => t.kind === kind)
    .filter((t) => new RegExp(`(^|[^a-z0-9])${escape(t.term)}($|[^a-z0-9])`).test(hay))
    .map((t) => ({ term: t.term, suggestion: t.suggestion }));
};

/** A typed price: ₹, "Rs 120", "INR 120", "120/-". The app's live chip is the only price. */
const TYPED_PRICE = /₹|\brs\.?\s*\d|\binr\s*\d|\d\s*\/-/i;

export const textOf = (layers: Layers): string =>
  [layers.headline, layers.subline ?? ''].filter((s) => s !== '').join(' \n ');

/** Share of the canvas the text boxes cover (overlaps counted twice: errs on the strict side). */
export const textDensity = (boxes: readonly TextBox[]): number =>
  boxes.reduce((sum, b) => {
    const w = Math.max(0, Math.min(1, b.x + b.w) - Math.max(0, b.x));
    const h = Math.max(0, Math.min(1, b.y + b.h) - Math.max(0, b.y));
    return sum + w * h;
  }, 0);

const ratioOk = (w: number, h: number, size: { width: number; height: number }) =>
  Math.abs(w / h - size.width / size.height) <= 0.02 * (size.width / size.height);

const pass = (check: CheckName, detail: string | null = null): CheckResult => ({
  check,
  passed: true,
  code: null,
  fix: null,
  detail,
});

const fail = (check: CheckName, code: ReturnCode, fix: string, detail: string | null = null) => ({
  check,
  passed: false,
  code,
  fix,
  detail,
});

/** The eight prechecks (guide rule 13), in the order the Studio lists them. */
export function precheck(input: PrecheckInput): {
  results: CheckResult[];
  passed: boolean;
  needsClinical: boolean;
} {
  const sized = Object.entries(input.renditions) as [PricedCode, Rendition][];
  const text = textOf(input.layers);

  const badSize = sized.filter(([code, r]) => {
    const size = PLACEMENT_SIZES[code];
    if (size === null) return true;
    if (input.format === 'IMAGE') return r.width !== size.width || r.height !== size.height;
    return (
      !size.video ||
      !ratioOk(r.width, r.height, size) ||
      Math.min(r.width, r.height) < Math.min(size.width, size.height) / 2
    );
  });
  const resolution =
    badSize.length === 0
      ? pass(
          'RESOLUTION',
          sized.length === 0
            ? 'No size uploaded yet: only the sponsored product card (P3) can use it'
            : sized.map(([c, r]) => `${c} ${String(r.width)}×${String(r.height)}`).join(', '),
        )
      : fail(
          'RESOLUTION',
          'CV-01',
          badSize
            .map(([code]) => {
              const size = PLACEMENT_SIZES[code];
              if (size === null) return `${code} uses the product card: remove this upload`;
              if (input.format === 'VIDEO' && !size.video) return `${code} takes images only`;
              return `${code} needs ${String(size.width)}×${String(size.height)}`;
            })
            .join('; '),
        );

  const heavy = sized.filter(([, r]) =>
    input.format === 'IMAGE'
      ? r.bytes > LIMITS.imageMaxBytes
      : r.bytes > LIMITS.videoMaxBytes ||
        (r.durationSeconds ?? Infinity) > LIMITS.videoMaxSeconds ||
        r.poster === undefined ||
        r.poster.bytes > LIMITS.imageMaxBytes,
  );
  const size =
    heavy.length === 0
      ? pass('FILE_SIZE_LENGTH')
      : fail(
          'FILE_SIZE_LENGTH',
          'CV-02',
          input.format === 'IMAGE'
            ? `Images must be under 500 KB: ${heavy.map(([c]) => c).join(', ')}`
            : `Motion must be ≤ 2 MB and ≤ 10 s with a poster image under 500 KB: ${heavy.map(([c]) => c).join(', ')}`,
        );

  const density = textDensity(input.layers.textBoxes);
  const densityCheck =
    density <= LIMITS.textDensityMax
      ? pass('TEXT_DENSITY', `${String(Math.round(density * 100))}% (limit 20%)`)
      : fail(
          'TEXT_DENSITY',
          'CV-03',
          'Shorten the headline or shrink the text boxes to cover at most 20%',
          `${String(Math.round(density * 100))}% (limit 20%)`,
        );

  const banned = findTerms(text, input.terms, 'BANNED_WORD');
  const bannedCheck =
    banned.length === 0
      ? pass('BANNED_WORDS')
      : {
          ...fail('BANNED_WORDS', 'CV-04', `Remove: ${banned.map((m) => m.term).join(', ')}`),
          matches: banned,
        };

  const price = TYPED_PRICE.test(text)
    ? fail(
        'PRICE_CONSISTENCY',
        'CV-05',
        'Remove the typed price: the live price chip shows the catalogue price',
      )
    : pass('PRICE_CONSISTENCY', 'Price comes from the live catalogue chip');

  const disease = findTerms(text, input.terms, 'DISEASE_TERM');
  const needsClinical = input.product?.rx === true || disease.length > 0;
  const rx = {
    ...pass(
      'RX_FLAG',
      needsClinical
        ? `Clinical Lead review is added (${input.product?.rx === true ? 'prescription product' : `disease claim: ${disease.map((m) => m.term).join(', ')}`})`
        : 'No prescription product or disease claim',
    ),
    ...(disease.length === 0 ? {} : { matches: disease }),
  };

  const offer =
    input.layers.cta === 'SEE_OFFER'
      ? fail(
          'LINKED_OFFER_EXPIRY',
          'CV-11',
          'Clearance offers are not available yet: choose another button',
        )
      : pass('LINKED_OFFER_EXPIRY', 'No linked offer');

  const claims = findTerms(text, input.terms, 'PROHIBITED_CLAIM');
  const claimCheck =
    claims.length === 0
      ? pass('PROHIBITED_CLAIMS')
      : {
          ...fail(
            'PROHIBITED_CLAIMS',
            'CV-06',
            claims
              .map((m) =>
                m.suggestion === null ? `Remove "${m.term}"` : `"${m.term}" → "${m.suggestion}"`,
              )
              .join('; '),
          ),
          matches: claims,
        };

  const results = [resolution, size, densityCheck, bannedCheck, price, rx, offer, claimCheck];
  return { results, passed: results.every((r) => r.passed), needsClinical };
}
