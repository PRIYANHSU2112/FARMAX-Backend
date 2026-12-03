import type { Access } from '../../middleware/access.js';
import type { SearchCaller } from '../../middleware/guards.js';
import { type IndexDef, type IndexName, VECTOR_DEPTH } from '../indexing/index.js';

/** What a caller can search. `medicines` = the products index filtered to `isMedicine`. */
export const SEARCH_TYPES = [
  'products',
  'medicines',
  'diseases',
  'warehouses',
  'inventory',
  'orders',
  'prescriptions',
] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];
/** Searched when the request names no types (each still needs the caller's access). */
export const DEFAULT_TYPES: readonly SearchType[] = [
  'products',
  'diseases',
  'warehouses',
  'inventory',
  'orders',
  'prescriptions',
];

export type Mode = 'EXACT' | 'KEYWORD' | 'SEMANTIC' | 'HYBRID';
export type RequestedMode = 'auto' | 'exact' | 'keyword' | 'semantic' | 'hybrid';
export type Clause = Record<string, unknown>;

export const indexOfType = (type: SearchType): IndexName =>
  type === 'medicines' ? 'products' : type;

/** NFKC, trimmed, single-spaced, lower-cased, ≤ 200 chars. */
export const normalizeQuery = (q: string): string =>
  q.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 200);

/**
 * Hides emails, phone numbers and long digit runs (7+ chars) before a query is logged or sent to
 * OpenAI. The unmasked query is only ever matched inside OpenSearch.
 */
export const maskQuery = (q: string): string =>
  q.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '#').replace(/\+?\d[\d\s-]{5,}\d/g, '#');

const ID_PATTERNS = [
  /^fxp-\d+$/, // product code
  /^ord-\d{2}-\d+$/, // order no
  /^rx-\d{2}-\d+$/, // prescription no
  /^\d{8,14}$/, // barcode
  /^(?=[a-z0-9._/-]*\d)(?=[a-z0-9._/-]*[a-z])[a-z0-9][a-z0-9._/-]{3,39}$/, // SKU-like
];

/** One token that looks like a code: matched as text + exact terms, never embedded. */
export const isIdLike = (q: string): boolean =>
  !q.includes(' ') && ID_PATTERNS.some((p) => p.test(q));

const warehouseScoped = (access: Access | null, key: string): Clause[] | null => {
  if (access === null) return null;
  const scope = access.scope(key);
  if (scope === 'ALL') return [];
  return scope.length === 0 ? null : [{ terms: { warehouseId: [...scope] } }];
};

/**
 * The filters that limit `type` to what the caller may see, built ONLY from the token. They go
 * inside every query (BM25 bool filter and the kNN pre-filter), never in post_filter, so hidden
 * docs can neither leak nor use up the kNN top-k. null = the type is not visible to this caller.
 */
export const aclFilters = (caller: SearchCaller, type: SearchType): Clause[] | null => {
  const access = caller.access;
  const catalogue = access?.isGlobal('catalogue.view') === true;
  switch (type) {
    case 'products':
      return catalogue ? [] : [{ term: { isPublic: true } }];
    case 'medicines':
      return [...(catalogue ? [] : [{ term: { isPublic: true } }]), { term: { isMedicine: true } }];
    case 'diseases':
      return catalogue ? [] : [{ term: { isPublic: true } }];
    case 'warehouses':
      return warehouseScoped(access, 'warehouse.view');
    case 'inventory':
      return warehouseScoped(access, 'inventory.view');
    case 'orders':
      if (caller.kind === 'CUSTOMER') return [{ term: { customerUserId: caller.userId } }];
      return access?.isGlobal('orders.view') === true ? [] : null;
    case 'prescriptions':
      if (caller.kind === 'CUSTOMER') return [{ term: { farmerUserId: caller.userId } }];
      if (access?.isGlobal('vets.view') === true) return [];
      return access?.holdsAnywhere('vets.consult') === true
        ? [{ term: { vetUserId: caller.userId } }]
        : null;
  }
};

/**
 * The mode one type runs in, decided per TYPE (never per user): codes → keyword (with exact-term
 * boosts, never sent to OpenAI); products / diseases → hybrid when their vectors are ready; the
 * rest → keyword. Explicit semantic / hybrid on a type without vectors answers keyword.
 */
export const resolveMode = (
  requested: RequestedMode,
  def: IndexDef,
  idLike: boolean,
  vectorsReady: boolean,
): Mode => {
  if (requested === 'exact') return 'EXACT';
  if (requested === 'keyword') return 'KEYWORD';
  if (requested === 'semantic') return def.vectors ? 'SEMANTIC' : 'KEYWORD';
  if (requested === 'hybrid') return def.vectors ? 'HYBRID' : 'KEYWORD';
  return !idLike && def.vectors && vectorsReady ? 'HYBRID' : 'KEYWORD';
};

const filtered = (filters: Clause[]) => (filters.length === 0 ? {} : { filter: filters });

/** Exact-term match on the index's code fields (normalised: case-insensitive). */
const exactQuery = (def: IndexDef, q: string, filters: Clause[]): Clause => ({
  bool: {
    should: def.exactFields.map((field) => ({ term: { [field]: q } })),
    minimum_should_match: 1,
    ...filtered(filters),
  },
});

/** BM25 with typo tolerance + phrase boost + exact-code boost. */
const keywordQuery = (def: IndexDef, q: string, filters: Clause[]): Clause => ({
  bool: {
    should: [
      {
        multi_match: {
          query: q,
          fields: [...def.textFields],
          fuzziness: 'AUTO',
          prefix_length: 1,
        },
      },
      { multi_match: { query: q, fields: [...def.textFields], type: 'phrase', boost: 2 } },
      ...def.exactFields.map((field) => ({ term: { [field]: { value: q, boost: 10 } } })),
    ],
    minimum_should_match: 1,
    ...filtered(filters),
  },
});

/** kNN with the ACL as an efficient pre-filter (lucene engine). */
const knnQuery = (vector: number[], filters: Clause[]): Clause => ({
  knn: {
    embedding: {
      vector,
      k: VECTOR_DEPTH,
      ...(filters.length === 0 ? {} : { filter: { bool: { filter: filters } } }),
    },
  },
});

/** The `_search` body of one type. Hybrid runs with `search_pipeline=farmx-hybrid`. */
export const searchBody = (input: {
  def: IndexDef;
  mode: Mode;
  q: string;
  vector: number[] | null;
  filters: Clause[];
  from: number;
  size: number;
}): Clause => {
  const { def, mode, q, vector, filters, from, size } = input;
  let query: Clause;
  if (mode === 'EXACT') query = exactQuery(def, q, filters);
  else if (mode === 'KEYWORD' || vector === null) query = keywordQuery(def, q, filters);
  else if (mode === 'SEMANTIC') query = knnQuery(vector, filters);
  else
    query = {
      hybrid: {
        pagination_depth: VECTOR_DEPTH,
        // The ACL sits in BOTH sub-queries (works on every OpenSearch version).
        queries: [keywordQuery(def, q, filters), knnQuery(vector, filters)],
      },
    };
  return { from, size, track_total_hits: 1000, _source: [...def.card], query };
};

/** Prefix suggestions on titles (search_as_you_type). */
export const suggestBody = (q: string, filters: Clause[]): Clause => ({
  size: 5,
  _source: ['title'],
  query: {
    bool: {
      must: [
        {
          multi_match: {
            query: q,
            type: 'bool_prefix',
            fields: ['title.sayt', 'title.sayt._2gram', 'title.sayt._3gram'],
          },
        },
      ],
      ...filtered(filters),
    },
  },
});

/** Opaque page cursor = the offset (results are capped at VECTOR_DEPTH). */
export const encodeCursor = (offset: number): string =>
  Buffer.from(JSON.stringify({ o: offset })).toString('base64url');

export const decodeCursor = (cursor: string): number | null => {
  try {
    const { o } = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { o?: unknown };
    return typeof o === 'number' && Number.isInteger(o) && o >= 0 && o < VECTOR_DEPTH ? o : null;
  } catch {
    return null;
  }
};
