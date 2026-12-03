import { createHash } from 'node:crypto';

import type { VariantFactsV1 } from '@farmx/infra/events';
import type {
  DiseaseSearchDocV1,
  OrderSearchDocV1,
  PrescriptionSearchDocV1,
  ProductSearchDocV1,
  StockSearchDocV1,
  WarehouseSearchDocV1,
} from '@farmx/infra/search';

import type { OwnerType } from '../../adapters/owners.js';

/** The OpenSearch indexes (D-66). Each is served through alias `farmx-<name>` → `farmx-<name>-v<N>`. */
export const INDEX_NAMES = [
  'products',
  'diseases',
  'warehouses',
  'inventory',
  'orders',
  'prescriptions',
] as const;
export type IndexName = (typeof INDEX_NAMES)[number];

export const aliasOf = (name: IndexName): string => `farmx-${name}`;
export const versionedName = (name: IndexName, version: number): string =>
  `farmx-${name}-v${version}`;
/** Search pipeline of hybrid queries: min-max normalisation, 0.6 BM25 / 0.4 kNN. */
export const HYBRID_PIPELINE = 'farmx-hybrid';
/** k and pagination depth of every hybrid / semantic query (= the cursor cap). */
export const VECTOR_DEPTH = 100;

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** What a builder returns: the `_source`, plus the text that gets a vector (vector indexes). */
export interface BuiltDoc {
  id: string;
  source: Record<string, unknown>;
  embedText?: string;
  /** Hash of the names other indexes copy; a change fans out re-index tasks. */
  namesHash?: string;
}

export interface BuildExtra {
  /** Variant facts from product-service (inventory names). */
  variants: ReadonlyMap<string, VariantFactsV1>;
}

export interface IndexDef<T = unknown> {
  name: IndexName;
  taskType: OwnerType;
  vectors: boolean;
  /** Bump when mappings or analyzers change: the admin list then says "reindex needed". */
  mappingVersion: number;
  properties: Record<string, unknown>;
  /** Text fields of keyword / hybrid queries (with boosts). */
  textFields: readonly string[];
  /** Keyword fields an id-like query matches exactly. */
  exactFields: readonly string[];
  /** `_source` fields returned to callers (never owner ACL ids, hashes or vectors). */
  card: readonly string[];
  build: (doc: T, extra: BuildExtra) => BuiltDoc;
}

/** Romanised Hindi / Hinglish → English (search time only). No Telugu (FarmX rule). */
export const SYNONYMS = [
  'khad, fertilizer, fertiliser, manure',
  'dawa, dawai, dava, medicine, medication, drug',
  'teeka, tika, vaccine, vaccination',
  'murgi, murga, poultry, chicken, hen, bird',
  'chooza, chooze, chick, chicks',
  'anda, ande, egg, eggs',
  'dana, chara, feed',
  'keeda, keede, worm, worms, dewormer, deworming',
  'bukhar, fever',
  'dast, diarrhea, diarrhoea',
  'khansi, cough',
  'antibiotic, antibiotics, antimicrobial',
] as const;

/** Index settings shared by every FarmX index (single node: no replicas, or health stays yellow). */
export const indexSettings = (vectors: boolean) => ({
  number_of_shards: 1,
  number_of_replicas: 0,
  refresh_interval: '1s',
  // Longer than the 2-minute task lease: a fenced-out writer can never revive a deleted doc.
  gc_deletes: '10m',
  ...(vectors ? { knn: true } : {}),
  analysis: {
    filter: {
      farmx_synonyms: { type: 'synonym_graph', synonyms: [...SYNONYMS] },
      farmx_stem: { type: 'stemmer', language: 'english' },
    },
    normalizer: { farmx_lower: { type: 'custom', filter: ['lowercase', 'asciifolding'] } },
    analyzer: {
      farmx_text: {
        type: 'custom',
        tokenizer: 'standard',
        filter: ['lowercase', 'asciifolding', 'farmx_stem'],
      },
      farmx_search: {
        type: 'custom',
        tokenizer: 'standard',
        filter: ['lowercase', 'asciifolding', 'farmx_synonyms', 'farmx_stem'],
      },
    },
  },
});

const KW = { type: 'keyword', normalizer: 'farmx_lower' };
const ID = { type: 'keyword' };
const STORED = { type: 'keyword', index: false };
const BOOL = { type: 'boolean' };
const INT = { type: 'integer' };
const DATE = { type: 'date' };
const TEXT = {
  type: 'text',
  analyzer: 'farmx_text',
  search_analyzer: 'farmx_search',
  // Built-in Hindi analyzer (no plugin) for Devanagari queries.
  fields: { hi: { type: 'text', analyzer: 'hindi' } },
};
const TITLE = {
  ...TEXT,
  fields: { ...TEXT.fields, sayt: { type: 'search_as_you_type', analyzer: 'farmx_text' } },
};

/** `knn_vector` of `dims` (lucene HNSW, cosine; lucene supports filtered kNN). */
export const vectorMapping = (dims: number) => ({
  type: 'knn_vector',
  dimension: dims,
  method: {
    name: 'hnsw',
    engine: 'lucene',
    space_type: 'cosinesimil',
    parameters: { m: 16, ef_construction: 128 },
  },
});

const textOf = (...parts: (string | null | undefined)[]): string =>
  parts.filter((p): p is string => p !== null && p !== undefined && p.trim() !== '').join('. ');

const products: IndexDef<ProductSearchDocV1> = {
  name: 'products',
  taskType: 'PRODUCT',
  vectors: true,
  mappingVersion: 1,
  properties: {
    title: TITLE,
    subtitle: STORED,
    code: KW,
    slug: KW,
    genericName: TEXT,
    brandName: TEXT,
    manufacturerName: TEXT,
    body: TEXT,
    tags: TEXT,
    ingredients: TEXT,
    diseaseIds: ID,
    diseaseNames: TEXT,
    skus: KW,
    barcodes: KW,
    variantNames: TEXT,
    drugSchedule: ID,
    isMedicine: BOOL,
    isPrescriptionRequired: BOOL,
    status: ID,
    isActive: BOOL,
    isPublic: BOOL,
    imageUrl: STORED,
    minPrice: STORED,
    maxPrice: STORED,
    ratingAvg: STORED,
    ratingCount: INT,
    contentHash: STORED,
    namesHash: STORED,
  },
  textFields: [
    'title^4',
    'title.hi^2',
    'genericName^3',
    'ingredients^3',
    'brandName^2',
    'diseaseNames^2',
    'tags^2',
    'variantNames',
    'manufacturerName',
    'body',
  ],
  exactFields: ['code', 'skus', 'barcodes', 'slug'],
  card: [
    'title',
    'subtitle',
    'code',
    'slug',
    'imageUrl',
    'isMedicine',
    'isPrescriptionRequired',
    'drugSchedule',
    'minPrice',
    'maxPrice',
    'ratingAvg',
    'ratingCount',
    'status',
    'isPublic',
  ],
  build: (p) => ({
    id: p.id,
    source: {
      title: p.name,
      subtitle: p.brandName,
      code: p.productCode,
      slug: p.slug,
      genericName: p.genericName,
      brandName: p.brandName,
      manufacturerName: p.manufacturerName,
      body: textOf(p.shortDescription, p.indications, p.description),
      tags: p.tags,
      ingredients: p.ingredients,
      diseaseIds: p.diseases.map((d) => d.id),
      diseaseNames: p.diseases.map((d) => d.name),
      skus: p.variants.map((v) => v.sku),
      barcodes: p.variants.flatMap((v) => (v.barcode === null ? [] : [v.barcode])),
      variantNames: p.variants.map((v) => v.name),
      drugSchedule: p.drugSchedule,
      isMedicine: p.isMedicine,
      isPrescriptionRequired: p.isPrescriptionRequired,
      status: p.status,
      isActive: p.isActive,
      isPublic: p.isPublic,
      imageUrl: p.imageUrl,
      minPrice: p.minPrice,
      maxPrice: p.maxPrice,
      ratingAvg: p.ratingAvg,
      ratingCount: p.ratingCount,
    },
    embedText: textOf(
      p.name,
      p.genericName,
      p.brandName,
      p.ingredients.join(', '),
      p.diseases.map((d) => d.name).join(', '),
      p.tags.join(', '),
      p.shortDescription,
      p.indications,
      p.description,
    ),
    // Inventory docs copy product / variant names and SKUs.
    namesHash: sha256(
      JSON.stringify([p.name, p.brandName, p.variants.map((v) => [v.sku, v.name, v.barcode])]),
    ),
  }),
};

const diseases: IndexDef<DiseaseSearchDocV1> = {
  name: 'diseases',
  taskType: 'DISEASE',
  vectors: true,
  mappingVersion: 1,
  properties: {
    title: TITLE,
    slug: KW,
    body: TEXT,
    iconUrl: STORED,
    isActive: BOOL,
    isPublic: BOOL,
    contentHash: STORED,
    namesHash: STORED,
  },
  textFields: ['title^4', 'title.hi^2', 'body'],
  exactFields: ['slug'],
  card: ['title', 'slug', 'iconUrl', 'isActive'],
  build: (d) => ({
    id: d.id,
    source: {
      title: d.name,
      slug: d.slug,
      body: d.description,
      iconUrl: d.iconUrl,
      isActive: d.isActive,
      isPublic: d.isPublic,
    },
    embedText: textOf(d.name, d.description),
    // Product docs copy disease names.
    namesHash: sha256(d.name),
  }),
};

const warehouses: IndexDef<WarehouseSearchDocV1> = {
  name: 'warehouses',
  taskType: 'WAREHOUSE',
  vectors: false,
  mappingVersion: 1,
  properties: {
    title: TITLE,
    code: KW,
    type: ID,
    status: ID,
    city: TEXT,
    district: TEXT,
    stateCode: ID,
    pinCode: KW,
    warehouseId: ID,
  },
  textFields: ['title^3', 'title.hi', 'city^2', 'district^2'],
  exactFields: ['code', 'pinCode'],
  card: ['title', 'code', 'type', 'status', 'city', 'district', 'stateCode', 'pinCode'],
  build: (w) => ({
    id: w.id,
    source: {
      title: w.name,
      code: w.code,
      type: w.type,
      status: w.status,
      city: w.city,
      district: w.district,
      stateCode: w.stateCode,
      pinCode: w.pinCode,
      warehouseId: w.id,
    },
  }),
};

const inventory: IndexDef<StockSearchDocV1> = {
  name: 'inventory',
  taskType: 'STOCK',
  vectors: false,
  mappingVersion: 1,
  properties: {
    title: TITLE,
    subtitle: TEXT,
    brandName: TEXT,
    sku: KW,
    barcode: KW,
    warehouseId: ID,
    variantId: ID,
    productId: ID,
    available: INT,
    reserved: INT,
    qcHold: INT,
    quarantined: INT,
    damaged: INT,
    expired: INT,
    nearExpiry: INT,
    lastMovementAt: DATE,
  },
  textFields: ['title^3', 'title.hi', 'subtitle^2', 'brandName'],
  exactFields: ['sku', 'barcode'],
  card: [
    'title',
    'subtitle',
    'sku',
    'warehouseId',
    'variantId',
    'available',
    'reserved',
    'qcHold',
    'quarantined',
    'damaged',
    'expired',
    'nearExpiry',
    'lastMovementAt',
  ],
  build: (s, { variants }) => {
    // Names come straight from product-service (no lag behind warehouse-service's projection).
    const f = variants.get(s.variantId);
    return {
      id: s.id,
      source: {
        title: f?.productName ?? null,
        subtitle: f?.variantName ?? null,
        brandName: f?.brandName ?? null,
        sku: f?.sku ?? null,
        barcode: f?.barcode ?? null,
        warehouseId: s.warehouseId,
        variantId: s.variantId,
        productId: f?.productId ?? null,
        available: s.available,
        reserved: s.reserved,
        qcHold: s.qcHold,
        quarantined: s.quarantined,
        damaged: s.damaged,
        expired: s.expired,
        nearExpiry: s.nearExpiry,
        lastMovementAt: s.lastMovementAt,
      },
    };
  },
};

const orders: IndexDef<OrderSearchDocV1> = {
  name: 'orders',
  taskType: 'ORDER',
  vectors: false,
  mappingVersion: 1,
  properties: {
    title: TITLE,
    code: KW,
    status: ID,
    paymentStatus: ID,
    customerUserId: ID,
    farmId: ID,
    grandTotal: STORED,
    placedAt: DATE,
    district: TEXT,
    pinCode: KW,
    lineNames: TEXT,
    skus: KW,
  },
  textFields: ['title^3', 'lineNames^2', 'district'],
  exactFields: ['code', 'skus', 'pinCode'],
  card: [
    'title',
    'status',
    'paymentStatus',
    'grandTotal',
    'placedAt',
    'district',
    'pinCode',
    'farmId',
  ],
  build: (o) => ({
    id: o.id,
    source: {
      title: o.orderNo,
      code: o.orderNo,
      status: o.status,
      paymentStatus: o.paymentStatus,
      customerUserId: o.customerUserId,
      farmId: o.farmId,
      grandTotal: o.grandTotal,
      placedAt: o.placedAt,
      district: o.district,
      pinCode: o.pinCode,
      lineNames: o.lines.map((l) => l.name),
      skus: o.lines.map((l) => l.sku),
    },
  }),
};

const prescriptions: IndexDef<PrescriptionSearchDocV1> = {
  name: 'prescriptions',
  taskType: 'PRESCRIPTION',
  // Clinical data never goes to OpenAI.
  vectors: false,
  mappingVersion: 1,
  properties: {
    title: TITLE,
    code: KW,
    farmId: ID,
    farmerUserId: ID,
    vetUserId: ID,
    issuedAt: DATE,
    validTill: DATE,
    drugs: TEXT,
  },
  textFields: ['title^3', 'drugs^2'],
  exactFields: ['code'],
  card: ['title', 'issuedAt', 'validTill', 'drugs', 'farmId'],
  build: (r) => ({
    id: r.id,
    source: {
      title: r.rxNo,
      code: r.rxNo,
      farmId: r.farmId,
      farmerUserId: r.farmerUserId,
      vetUserId: r.vetUserId,
      issuedAt: r.issuedAt,
      validTill: r.validTill,
      drugs: r.drugs,
    },
  }),
};

export const INDEXES: Readonly<Record<IndexName, IndexDef>> = {
  products,
  diseases,
  warehouses,
  inventory,
  orders,
  prescriptions,
} as Record<IndexName, IndexDef>;

/** The index an owner entity type feeds. */
export const indexOfTask = (type: OwnerType): IndexDef => {
  const def = Object.values(INDEXES).find((d) => d.taskType === type);
  if (def === undefined) throw new Error(`no index for ${type}`);
  return def;
};

/** Mappings + `_meta` of a new index version (the meta says which model wrote the vectors). */
export const indexBody = (def: IndexDef, embedding: { model: string; dims: number }) => ({
  settings: indexSettings(def.vectors),
  mappings: {
    dynamic: false,
    _meta: {
      mappingVersion: def.mappingVersion,
      ...(def.vectors ? { embeddingModel: embedding.model, embeddingDims: embedding.dims } : {}),
    },
    properties: {
      ...def.properties,
      ...(def.vectors ? { embedding: vectorMapping(embedding.dims) } : {}),
    },
  },
});

/** Hash of the embedded text AND the model + dims, so a model change never reuses old vectors. */
export const contentHashOf = (text: string, model: string, dims: number): string =>
  sha256(JSON.stringify([model, dims, text]));
