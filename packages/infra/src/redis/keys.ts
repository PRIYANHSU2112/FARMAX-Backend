/**
 * Redis key builders. Every key is `farmx:<service>:<version>:<parts...>`, e.g.
 * `farmx:auth:v1:user:123`, `farmx:gateway:v1:ratelimit:default:123`.
 *
 * `<version>` is the *cache schema* version of that service's cached data. Bump it when
 * the shape of cached values changes (old entries are then never read and expire by TTL).
 * It is unrelated to npm package versions, and no historical data is kept.
 */
export const KEY_ROOT = 'farmx';

export interface KeyspaceOptions {
  service: string;
  /** Cache schema version, e.g. `v1`. */
  version: string;
}

export interface Keyspace {
  readonly service: string;
  readonly version: string;
  /** `farmx:<service>:<version>` */
  readonly prefix: string;
  /** Builds `prefix:part1:part2...`. Parts must be non-empty and contain no `:`, `*` or whitespace. */
  key: (...parts: (string | number)[]) => string;
}

const SEGMENT = /^[A-Za-z0-9._@+-]+$/;
const assertSegment = (value: string, what: string): void => {
  if (!SEGMENT.test(value)) throw new Error(`Invalid redis key ${what}: "${value}"`);
};

export function createKeyspace(options: KeyspaceOptions): Keyspace {
  assertSegment(options.service, 'service');
  if (!/^v\d+$/.test(options.version)) {
    throw new Error(`Invalid cache version "${options.version}" (expected v1, v2, ...)`);
  }
  const prefix = `${KEY_ROOT}:${options.service}:${options.version}`;
  return {
    service: options.service,
    version: options.version,
    prefix,
    key: (...parts) => {
      if (parts.length === 0) throw new Error('A redis key needs at least one part');
      const segments = parts.map(String);
      for (const segment of segments) assertSegment(segment, 'part');
      return `${prefix}:${segments.join(':')}`;
    },
  };
}

/** Current cache schema versions per service. Bump here when cached shapes change. */
export const CACHE_VERSIONS = {
  auth: 'v1',
  gateway: 'v1',
  media: 'v1',
  farm: 'v1',
  catalog: 'v1',
  product: 'v1',
  user: 'v1',
  order: 'v1',
  inventory: 'v1',
  payment: 'v1',
  notification: 'v1',
  call: 'v1',
  wallet: 'v1',
  support: 'v1',
  warehouse: 'v1',
  quality: 'v1',
  vet: 'v2',
  search: 'v1',
  logistics: 'v1',
  ads: 'v1',
  vendor: 'v1',
  accounting: 'v1',
} as const;

const authKeyspace = createKeyspace({ service: 'auth', version: CACHE_VERSIONS.auth });
const gatewayKeyspace = createKeyspace({ service: 'gateway', version: CACHE_VERSIONS.gateway });
const mediaKeyspace = createKeyspace({ service: 'media', version: CACHE_VERSIONS.media });

export const authKeys = {
  keyspace: authKeyspace,
  user: (id: string) => authKeyspace.key('user', id),
  session: (id: string) => authKeyspace.key('session', id),
  /** Account-recovery token (hash) → userId. Single use (GETDEL), TTL 10 min. */
  accountRecovery: (tokenHash: string) => authKeyspace.key('account-recovery', tokenHash),
  /** Session id revoked; written by auth-service, read by the gateway. */
  revokedSid: (sid: string) => authKeyspace.key('revoked', 'sid', sid),
  /** Access-token id blacklisted at logout; TTL = remaining token lifetime. */
  revokedJti: (jti: string) => authKeyspace.key('revoked', 'jti', jti),
  /** Pending MFA login challenge: `{ userId, attempts, … }`. TTL 5 min. */
  mfaChallenge: (id: string) => authKeyspace.key('mfa-challenge', id),
  /** Single-use password-reset token (stored by SHA-256). TTL 10 min. */
  passwordReset: (tokenHash: string) => authKeyspace.key('pwd-reset', tokenHash),
  loginFail: (email: string) => authKeyspace.key('login-fail', email),
  /**
   * Live OTP for one purpose and destination: `{ codeHmac, attempts, userId, channel }`.
   * `destHash` = HMAC-SHA256(pepper, phone|email) hex, so raw identifiers never appear in keys.
   * TTL 5 min; deleted on success or after max attempts (single use).
   */
  otp: (purpose: string, destHash: string) => authKeyspace.key('otp', purpose, destHash),
  /** Resend cooldown for an OTP purpose + destination. TTL 30–60 s. */
  otpCooldown: (purpose: string, destHash: string) =>
    authKeyspace.key('otp-cooldown', purpose, destHash),
  /** Fixed-window rate-limit counter, e.g. rateLimit('otp-send', 'dest', hash) / ('login', 'ip', ip). */
  rateLimit: (action: string, dimension: 'dest' | 'ip' | 'id' | 'user', value: string) =>
    authKeyspace.key('rl', action, dimension, value),
  /** Short-lived refresh-rotation grace marker: old session id → new session id. TTL ~10 s. */
  rotationGrace: (sid: string) => authKeyspace.key('rotation-grace', sid),
  /** Cached effective permissions for a user (invalidated on any role/assignment change). */
  permissions: (userId: string) => authKeyspace.key('perms', userId),
  /** Global RBAC version; a cached `perms` entry is valid only while its `v` equals this. */
  rbacVersion: () => authKeyspace.key('rbac-version'),
  lock: (resource: string) => authKeyspace.key('lock', resource),
  idempotency: (key: string) => authKeyspace.key('idem', key),
};

export const gatewayKeys = {
  keyspace: gatewayKeyspace,
  rateLimit: (id: string, route = 'default') => gatewayKeyspace.key('ratelimit', route, id),
  lock: (resource: string) => gatewayKeyspace.key('lock', resource),
};

const farmKeyspace = createKeyspace({ service: 'farm', version: CACHE_VERSIONS.farm });

export const farmKeys = {
  keyspace: farmKeyspace,
  /** Farm detail view. TTL 10 min; deleted after every write to the farm. */
  farm: (id: string) => farmKeyspace.key('farm', id),
  /** First page of a user's farms. TTL 5 min; deleted on create / status change. */
  userFarms: (userId: string) => farmKeyspace.key('user-farms', userId),
  /** Immutable Farm ID → farm id. TTL 7 days. */
  code: (farmCode: string) => farmKeyspace.key('code', farmCode),
  /** Pin-code master row. TTL 24 h; deleted on admin edit. */
  pin: (pinCode: string) => farmKeyspace.key('pin', pinCode),
  /** GST portal snapshot. TTL 24 h. */
  gstin: (gstin: string) => farmKeyspace.key('gstin', gstin),
  /** Pending Aadhaar OTP transaction of an owner. TTL 10 min. */
  aadhaarTxn: (ownerId: string) => farmKeyspace.key('aadhaar-txn', ownerId),
  /** Admin dashboard counters. TTL 60 s. */
  stats: () => farmKeyspace.key('stats'),
  /** D-76 admin farm metrics of one month. TTL 1 h. */
  metrics: (month: string) => farmKeyspace.key('metrics', month),
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'owner', value: string) =>
    farmKeyspace.key('rl', action, dimension, value),
  /** Stored response of an idempotent POST, per user + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, key: string) => farmKeyspace.key('idem', userId, key),
  /** Content generation: INCR on every reader-visible change; feed/detail keys embed it (no scans). */
  contentGen: () => farmKeyspace.key('content', 'gen'),
  /** One feed / search page for a reader segment (hash of the normalised query + gen). TTL 60 s. */
  contentPage: (gen: string, hash: string) => farmKeyspace.key('content', 'page', gen, hash),
  /** Published item detail by id or slug (+ gen). TTL 5 min. */
  contentDetail: (gen: string, idOrSlug: string) =>
    farmKeyspace.key('content', 'detail', gen, idOrSlug),
  /** Reader context (territory, production types, coordinates — server-side only). TTL 5 min. */
  contentReader: (userId: string, farmId: string) =>
    farmKeyspace.key('content', 'reader', userId, farmId),
  /** Per-reader daily view dedupe. TTL 24 h. */
  contentViewed: (contentId: string, userId: string) =>
    farmKeyspace.key('content', 'viewed', contentId, userId),
  /** Buffered engagement counters (hash field `<id>:<counter>`), flushed by content-tick. */
  contentCounters: () => farmKeyspace.key('content', 'counters'),
};

const catalogKeyspace = createKeyspace({ service: 'catalog', version: CACHE_VERSIONS.catalog });

export const catalogKeys = {
  keyspace: catalogKeyspace,
  /** Snapshot of every live category (flat rows + ETag). TTL 10 min; deleted after any write. */
  categoryTree: () => catalogKeyspace.key('category-tree'),
  /** Snapshot of every live, active brand (rows + ETag). TTL 10 min; deleted after any write. */
  brands: () => catalogKeyspace.key('brands'),
  /** Snapshot of live placements + their live banners (rows + ETag). TTL 5 min; deleted after any write. */
  banners: () => catalogKeyspace.key('banners'),
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    catalogKeyspace.key('rl', action, dimension, value),
  /** Stored response of an idempotent POST, per user + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, key: string) => catalogKeyspace.key('idem', userId, key),
};

const productKeyspace = createKeyspace({ service: 'product', version: CACHE_VERSIONS.product });

export const productKeys = {
  keyspace: productKeyspace,
  /** D-76 admin metrics answer, e.g. ('catalogue', from, to). TTL 60 s (today) / 1 h. */
  metrics: (...parts: string[]) => productKeyspace.key('metrics', ...parts),
  /** Bumped (INCR) on every product write: list-cache keys embed it, so no key scans. */
  listVersion: () => productKeyspace.key('list-version'),
  /** One storefront list page (hash of the normalised query + listVersion). TTL 60 s. */
  list: (version: string, hash: string) => productKeyspace.key('list', version, hash),
  /** Storefront filter facets for one normalised selection (+ listVersion). TTL 60 s. */
  filters: (version: string, hash: string) => productKeyspace.key('filters', version, hash),
  /** Public product detail by slug. TTL 10 min; deleted after a write. */
  product: (slug: string) => productKeyspace.key('product', slug),
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    productKeyspace.key('rl', action, dimension, value),
  /** Stored response of an idempotent POST, per user + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, key: string) => productKeyspace.key('idem', userId, key),
  /** Bumped (INCR) when a product's published reviews change: review-page keys embed it. */
  reviewsVersion: (productId: string) => productKeyspace.key('reviews-version', productId),
  /** One storefront review page (product + version + hash of the query). TTL 120 s. */
  reviewsPage: (productId: string, version: string, hash: string) =>
    productKeyspace.key('reviews', productId, version, hash),
  /** Public rating summary of a product. TTL 10 min; deleted after a change. */
  ratingSummary: (productId: string) => productKeyspace.key('rating-summary', productId),
  /** Masked reviewer name from auth-service ("Ramesh K."). TTL 24 h. */
  reviewAuthor: (userId: string) => productKeyspace.key('review-author', userId),
  /** Admin review analytics for one normalised query. TTL 5 min. */
  reviewAnalytics: (hash: string) => productKeyspace.key('review-analytics', hash),
};

const userKeyspace = createKeyspace({ service: 'user', version: CACHE_VERSIONS.user });

export const userKeys = {
  keyspace: userKeyspace,
  /** product-service card (or a 'missing' marker) for wishlist hydration. TTL 120 s. */
  productCard: (productId: string) => userKeyspace.key('product-card', productId),
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    userKeyspace.key('rl', action, dimension, value),
  /** Stored response of an idempotent POST, per user + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, key: string) => userKeyspace.key('idem', userId, key),
  /** Home SDUI: live layout snapshot of one page (sections + items). TTL 30 s; deleted on publish. */
  homeLayout: (page: string) => userKeyspace.key('home', 'layout', page),
  /**
   * Home SDUI: one page of a product section. TTL 60 s (`stale` copy 10 min). `cursor` must be
   * key-safe (the caller hashes product-service's opaque cursor).
   */
  homeSection: (
    page: string,
    publishRev: number,
    sectionKey: string,
    nodeId: string,
    cursor: string,
    limit: number,
    stale = false,
  ) =>
    userKeyspace.key(
      'home',
      stale ? 'sec-stale' : 'sec',
      page,
      String(publishRev),
      sectionKey,
      nodeId,
      cursor,
      String(limit),
    ),
  /** Home SDUI: farmer context (farm → territory, depot, farm type). TTL 10 min. */
  homeContext: (userId: string, farmId: string) => userKeyspace.key('home', 'ctx', userId, farmId),
  /**
   * Home SDUI + Categories page: catalog data (a banner placement, root categories, Shop by
   * Problem diseases, featured brands, flock stages). TTL 60 s (`stale` 10 min).
   */
  homeCatalog: (
    kind: 'banner' | 'categories' | 'diseases' | 'brands' | 'stages',
    id: string,
    stale = false,
  ) => userKeyspace.key('home', stale ? 'cat-stale' : 'cat', kind, id),
  /** Home SDUI: one allowlisted feed (per user, or `shared`). Short TTL. */
  homeFeed: (feedKey: string, scope: string) => userKeyspace.key('home', 'feed', feedKey, scope),
};

const orderKeyspace = createKeyspace({ service: 'order', version: CACHE_VERSIONS.order });

export const orderKeys = {
  keyspace: orderKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    orderKeyspace.key('rl', action, dimension, value),
  /** Public offers page, per category filter ('all' = none). TTL 60 s. */
  publicOffers: (categoryId: string) => orderKeyspace.key('public-offers', categoryId),
  /** D-80 cart: delivery PIN + state of one saved address of a user. TTL 300 s. */
  deliveryAddress: (userId: string, addressId: string) =>
    orderKeyspace.key('delivery-address', userId, addressId),
  /** Admin order dashboard counters. TTL 30 s. */
  adminStats: () => orderKeyspace.key('admin-stats'),
  /** Sales report of two India days. TTL 60 s. */
  adminSales: (from: string, to: string) => orderKeyspace.key('admin-sales', from, to),
  /** D-76 metrics answer, e.g. ('marketplace', from, to) or ('growth', month). */
  adminMetrics: (...parts: string[]) => orderKeyspace.key('admin-metrics', ...parts),
};

const inventoryKeyspace = createKeyspace({
  service: 'inventory',
  version: CACHE_VERSIONS.inventory,
});

export const inventoryKeys = {
  keyspace: inventoryKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    inventoryKeyspace.key('rl', action, dimension, value),
  /** Allocation candidates for one PIN code (coverage + warehouse flags) at a coverage version. TTL 60 s. */
  coverage: (version: string, pinCode: string) =>
    // 'coverage-v2' (D-80): entries now carry stateCode; older cached shapes are never read.
    inventoryKeyspace.key('coverage-v2', version, pinCode),
  /** INCR on every warehouse / coverage write, so every cached coverage key is skipped at once. */
  coverageVersion: () => inventoryKeyspace.key('coverage-version'),
  /** D-76 admin metrics answer, e.g. ('matching', from, to). TTL 1 h. */
  metrics: (...parts: string[]) => inventoryKeyspace.key('metrics', ...parts),
};

const paymentKeyspace = createKeyspace({ service: 'payment', version: CACHE_VERSIONS.payment });

export const paymentKeys = {
  keyspace: paymentKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    paymentKeyspace.key('rl', action, dimension, value),
  /** Mock gateway state of one payment (dev / test only). TTL 7 days. */
  mockPayment: (providerPaymentId: string) => paymentKeyspace.key('mock', 'pay', providerPaymentId),
  /** Mock gateway payment ids of one gateway order (dev / test only). */
  mockOrder: (providerOrderId: string) => paymentKeyspace.key('mock', 'order', providerOrderId),
  /** Mock gateway refunds of one payment (dev / test only). */
  mockRefunds: (providerPaymentId: string) =>
    paymentKeyspace.key('mock', 'refunds', providerPaymentId),
  /** D-76 admin metrics answer, e.g. ('rails', from, to). TTL 60 s (today) / 1 h. */
  metrics: (...parts: string[]) => paymentKeyspace.key('metrics', ...parts),
};

const notificationKeyspace = createKeyspace({
  service: 'notification',
  version: CACHE_VERSIONS.notification,
});

export const notificationKeys = {
  keyspace: notificationKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    notificationKeyspace.key('rl', action, dimension, value),
  /** Pub/sub channel carrying live inbox events to SSE streams on every replica. */
  liveChannel: () => notificationKeyspace.key('live'),
  /** Open SSE streams of one user (INCR / DECR, TTL refreshed by heartbeats). */
  streams: (userId: string) => notificationKeyspace.key('streams', userId),
};

const callKeyspace = createKeyspace({ service: 'call', version: CACHE_VERSIONS.call });

/**
 * call-service (D-53). Availability pages embed TWO generations, so no key is ever scanned:
 * `poolGen` (INCR on any expert / rule / break / time-off / holiday / settings change) and
 * `dayGen(date)` (INCR on any hold / booking change touching that IST date).
 */
export const callKeys = {
  keyspace: callKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    callKeyspace.key('rl', action, dimension, value),
  /** Stored response of an idempotent mutation, per user + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, key: string) => callKeyspace.key('idem', userId, key),
  poolGen: () => callKeyspace.key('pool-gen'),
  /** `date` = IST calendar date `YYYY-MM-DD`. */
  dayGen: (date: string) => callKeyspace.key('day-gen', date),
  /** Slot grid / calendar-dots page. TTL 30 s. */
  availability: (poolGen: string, dayGen: string, hash: string) =>
    callKeyspace.key('avail', poolGen, dayGen, hash),
  /** Eligible expert pool for (brand, category). TTL 5 min. */
  pool: (poolGen: string, brandId: string, categoryId: string) =>
    callKeyspace.key('pool', poolGen, brandId, categoryId),
  /** Recommended-expert card. TTL 30 s. */
  recommended: (poolGen: string, hash: string) => callKeyspace.key('rec', poolGen, hash),
  /** Options + settings snapshot (+ ETag). TTL 10 min; deleted on write. */
  config: () => callKeyspace.key('config'),
  /** Expert app heartbeat. TTL 90 s; alive = online. */
  presence: (expertId: string) => callKeyspace.key('presence', expertId),
  /** Product storefront card. TTL 60 s. */
  productCard: (productId: string) => callKeyspace.key('product-card', productId),
  /** Price quote for a quantity. TTL 60 s (preview only; hold + confirm re-quote). */
  quote: (productId: string, qty: number) => callKeyspace.key('quote', productId, qty),
  /** Category ids root → self. TTL 10 min. */
  categoryPath: (categoryId: string) => callKeyspace.key('category-path', categoryId),
  /** Farm snapshot (ownership, territory). TTL 60 s. */
  farm: (farmId: string) => callKeyspace.key('farm', farmId),
};

export const mediaKeys = {
  keyspace: mediaKeyspace,
  /** Fixed-window upload counter per user (value is the user id). */
  uploadRateLimit: (userId: string) => mediaKeyspace.key('rl', 'upload', userId),
};

const walletKeyspace = createKeyspace({ service: 'wallet', version: CACHE_VERSIONS.wallet });

/**
 * wallet-service (D-54). Rate limits ONLY: balances, idempotency and ledger state live in
 * Postgres, never in Redis.
 */
export const walletKeys = {
  keyspace: walletKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    walletKeyspace.key('rl', action, dimension, value),
};

const supportKeyspace = createKeyspace({ service: 'support', version: CACHE_VERSIONS.support });

/**
 * support-service. Tickets, messages and SLA state live in Postgres; Redis holds caches, limits,
 * WebSocket connect tokens / counters and the realtime fan-out channel only.
 */
export const supportKeys = {
  keyspace: supportKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    supportKeyspace.key('rl', action, dimension, value),
  /** Generation of the config snapshot (INCR on every admin config write). */
  configGen: () => supportKeyspace.key('config-gen'),
  /** Config snapshot (settings, topics, rules, SLA, calendars) of one generation. TTL 10 min. */
  config: (gen: string) => supportKeyspace.key('config', gen),
  /** D-76 admin service metrics of one India-day range. TTL 60 s (range ending today) or 1 h. */
  metrics: (from: string, to: string) => supportKeyspace.key('metrics', from, to),
  /** Generation of published help content (FAQ, legal). INCR on every content write. */
  contentGen: () => supportKeyspace.key('content-gen'),
  /** One cached help-content page of a generation. TTL 10 min. */
  content: (gen: string, hash: string) => supportKeyspace.key('content', gen, hash),
  /** Single-use WebSocket connect token. TTL 60 s. */
  wsToken: (token: string) => supportKeyspace.key('ws-token', token),
  /** Realtime fan-out channel (all replicas). */
  wsChannel: () => supportKeyspace.key('ws'),
  /** Open sockets of one user across replicas. TTL refreshed by heartbeats. */
  wsConnections: (userId: string) => supportKeyspace.key('ws-conns', userId),
  /** Inbound frame rate limit of one user. */
  wsRate: (userId: string) => supportKeyspace.key('ws-rl', userId),
  /** Agent presence (an open agent socket). TTL 90 s, refreshed while connected. */
  agentOnline: (userId: string) => supportKeyspace.key('agent-online', userId),
};

const warehouseKeyspace = createKeyspace({
  service: 'warehouse',
  version: CACHE_VERSIONS.warehouse,
});

/** warehouse-service (D-56). Master data lives in Postgres; Redis holds limits and caches. */
export const warehouseKeys = {
  keyspace: warehouseKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    warehouseKeyspace.key('rl', action, dimension, value),
  /** Staff contact (name, email, phone) from auth-service. TTL 5 min. */
  contact: (userId: string) => warehouseKeyspace.key('contact', userId),
  /** D-76 admin metrics answer, e.g. ('fulfilment', from, to). TTL 60 s (today) / 1 h. */
  metrics: (...parts: string[]) => warehouseKeyspace.key('metrics', ...parts),
  /** Visible catalog categories (id → name). TTL 10 min. */
  categories: () => warehouseKeyspace.key('categories'),
  /**
   * D-62 gate: change counter of one warehouse's gate data (INCR after every committed gate
   * write). Part of every gate ETag and cache key, so a cached body is never older than a write.
   */
  gateVersion: (warehouseId: string) => warehouseKeyspace.key('gate', 'v', warehouseId),
  /** D-62 gate: cached dashboard body (version + minute bucket in the key). TTL 60 s. */
  gateCache: (warehouseId: string, name: string, version: string, bucket: number, hash: string) =>
    warehouseKeyspace.key('gate', 'c', warehouseId, name, version, bucket, hash),
  /** Stored response of an idempotent write, per user + route + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, routeId: string, key: string) =>
    warehouseKeyspace.key('idem', userId, routeId, key),
};

const qualityKeyspace = createKeyspace({ service: 'quality', version: CACHE_VERSIONS.quality });

/** quality-service (D-60). Samples, COAs and decisions live in Postgres; Redis holds limits only. */
export const qualityKeys = {
  keyspace: qualityKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    qualityKeyspace.key('rl', action, dimension, value),
};

const logisticsKeyspace = createKeyspace({
  service: 'logistics',
  version: CACHE_VERSIONS.logistics,
});

/** logistics-service (D-67, driver app). Postgres is the source of truth; Redis holds limits + caches. */
export const logisticsKeys = {
  keyspace: logisticsKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    logisticsKeyspace.key('rl', action, dimension, value),
  /** D-76 admin metrics answer, e.g. ('cold-chain', from, to). TTL 60 s (today) / 1 h. */
  metrics: (...parts: string[]) => logisticsKeyspace.key('metrics', ...parts),
  /** Stored response of an idempotent write, per user + route + Idempotency-Key. TTL 72 h (offline queue). */
  idempotency: (userId: string, routeId: string, key: string) =>
    logisticsKeyspace.key('idem', userId, routeId, key),
  /** Driver id + status of one auth user (driver-app guard). TTL 60 s; profile writes delete it. */
  driverOf: (userId: string) => logisticsKeyspace.key('driver', userId),
  /** Driver-app trip manifest from warehouse (short TTL; dropped on trip events and driver actions). */
  manifest: (tripId: string) => logisticsKeyspace.key('manifest', tripId),
  /** Home weather card per ~11 km cell ('16.8_81.7'). Fresh 30 min, kept 60 min. */
  weather: (cell: string) => logisticsKeyspace.key('weather', cell),
  /** Bank + branch of an IFSC (public lookup). TTL 30 days. */
  ifsc: (code: string) => logisticsKeyspace.key('ifsc', code),
};

const searchKeyspace = createKeyspace({ service: 'search', version: CACHE_VERSIONS.search });

/** search-service (D-66). OpenSearch + Postgres hold the data; Redis holds limits and caches. */
export const searchKeys = {
  keyspace: searchKeyspace,
  /** D-76 admin metrics answer, e.g. ('liquidity', from, to). TTL 1 h. */
  metrics: (...parts: string[]) => searchKeyspace.key('metrics', ...parts),
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    searchKeyspace.key('rl', action, dimension, value),
  /** Query embedding, keyed by sha256(model:dims:maskedQuery) hex. TTL 7 days. */
  queryVector: (hash: string) => searchKeyspace.key('qv', hash),
  /** Anonymous suggest answer for one prefix hash. TTL 60 s. */
  suggest: (hash: string) => searchKeyspace.key('sg', hash),
};

const vetKeyspace = createKeyspace({ service: 'vet', version: CACHE_VERSIONS.vet });

/**
 * vet-service (D-63). Clinical data lives in Postgres; Redis holds caches, limits and presence.
 * A cache is never the source of truth: on a Redis error the service reads Postgres.
 */
export const vetKeys = {
  keyspace: vetKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    vetKeyspace.key('rl', action, dimension, value),
  /**
   * Farm-access decision of one user on one farm. TTL 60 s. A `farm.access_revoked.v1` consumer
   * will delete it at once (Future: farm-service has no delegates / transfers yet).
   */
  farmAccess: (userId: string, farmId: string) => vetKeyspace.key('farmacc', userId, farmId),
  /** Settings snapshot (all keys). TTL 60 s; every settings write deletes it. */
  settings: () => vetKeyspace.key('settings'),
  /** Active option lists (chips, tags). TTL 60 s; every option write deletes it. */
  options: () => vetKeyspace.key('options'),
  /**
   * Version of the farmer-facing vet pool (profiles, rules, time off, holidays, labels,
   * thresholds). INCR after every committed write that changes it; part of the pool key.
   */
  poolGen: () => vetKeyspace.key('pool', 'gen'),
  /** Cached pool snapshot of one version. TTL 60 s (bounds staleness if an INCR fails). */
  pool: (gen: string) => vetKeyspace.key('pool', gen),
  /** ZSET vetId → last heartbeat (ms). Online = heartbeat within 90 s. */
  presence: () => vetKeyspace.key('presence'),
  /** Single-use chat socket connect token (GETDEL). TTL 60 s. */
  wsToken: (token: string) => vetKeyspace.key('ws-token', token),
  /** Redis Stream every vet-service replica reads (realtime fan-out, fed by the outbox relay). */
  wsStream: () => vetKeyspace.key('rt'),
  /** Open chat sockets of a user across replicas. TTL 120 s (refreshed by heartbeats). */
  wsConnections: (userId: string) => vetKeyspace.key('ws-conns', userId),
  /** Inbound chat frames per user (fixed window). */
  wsRate: (userId: string) => vetKeyspace.key('ws-rl', userId),
  /** D-81: queue requests a vet hid (SET of consult ids). TTL 1 h (a request waits ≤ 30 min). */
  queueHidden: (vetId: string) => vetKeyspace.key('q-hide', vetId),
  /** D-81 P4: a participant is still in the call (socket rtc.heartbeat every 30 s, TTL 90 s). */
  rtcHeartbeat: (sessionId: string, userId: string) => vetKeyspace.key('rtc-hb', sessionId, userId),
  /** D-81 vet app home (JSON). TTL 15 s. */
  appHome: (vetId: string) => vetKeyspace.key('app-home', vetId),
  /** D-81 vet app analytics per period (JSON). TTL 60 s. */
  appAnalytics: (vetId: string, days: number) => vetKeyspace.key('app-an', vetId, String(days)),
  /** D-81 clinical medicine list from product-service (JSON). TTL 10 min. */
  medicines: () => vetKeyspace.key('medicines'),
};

const adsKeyspace = createKeyspace({ service: 'ads', version: CACHE_VERSIONS.ads });

/**
 * ads-service (D-73). Seats, money and bookings live in Postgres; Redis only holds limits, the
 * idempotency store and short read caches. On a Redis error the service reads Postgres.
 */
export const adsKeys = {
  keyspace: adsKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    adsKeyspace.key('rl', action, dimension, value),
  /** Stored response of an idempotent write, per user + route + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, routeId: string, key: string) =>
    adsKeyspace.key('idem', userId, routeId, key),
  /** Rate card in force (JSON). TTL 60 s; every rate-card decision deletes it. */
  rateCard: () => adsKeyspace.key('rate-card'),
  /** Audience count of one filter set (hash of the sorted filters). TTL 60 s. */
  audience: (hash: string) => adsKeyspace.key('aud', hash),
  /** Geo tree (district → mandal) from farm-service. TTL 10 min. */
  geoTree: () => adsKeyspace.key('geo'),
  /** LIVE bookings of one placement today (serving index JSON). TTL 60 s; transitions delete it. */
  serveIndex: (placement: string) => adsKeyspace.key('serve', placement),
  /** A customer's farms, mandal, depots and offers consent (farm-service). TTL 15 min. */
  targeting: (userId: string) => adsKeyspace.key('tgt', userId),
  /** Product name, packs and prices for the live chip (product-service). TTL 5 min. */
  chips: (productId: string) => adsKeyspace.key('chip', productId),
  /** Impressions of one ad for one farm on one IST day (frequency cap). TTL 2 days. */
  frequency: (day: string, bookingId: string, farmId: string) =>
    adsKeyspace.key('freq', day, bookingId, farmId),
  /** An app event id already ingested (dedupe before the DB). TTL 8 days. */
  event: (eventId: string) => adsKeyspace.key('evt', eventId),
  /** One admin insights answer (revenue / health) for one query. TTL 60 s. */
  insights: (page: string, hash: string) => adsKeyspace.key('ins', page, hash),
};

const vendorKeyspace = createKeyspace({ service: 'vendor', version: CACHE_VERSIONS.vendor });

/**
 * vendor-service (D-77 settlement). Money lives in Postgres; Redis only holds limits, the
 * idempotency store and the 30 s KPI cache. On a Redis error the service reads Postgres.
 */
export const vendorKeys = {
  keyspace: vendorKeyspace,
  rateLimit: (action: string, dimension: 'user' | 'ip' | 'phone' | 'app' | 'id', value: string) =>
    vendorKeyspace.key('rl', action, dimension, value),
  /** Stored response of an idempotent write, per user + route + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, routeId: string, key: string) =>
    vendorKeyspace.key('idem', userId, routeId, key),
  /** Settlement KPIs (JSON). TTL 30 s. */
  kpis: () => vendorKeyspace.key('kpis'),
};

const accountingKeyspace = createKeyspace({
  service: 'accounting',
  version: CACHE_VERSIONS.accounting,
});

/** accounting-service: the books live in Postgres; Redis only holds limits and the idempotency store. */
export const accountingKeys = {
  keyspace: accountingKeyspace,
  rateLimit: (action: string, userId: string) =>
    accountingKeyspace.key('rl', action, 'user', userId),
  /** Stored response of an idempotent write, per user + route + Idempotency-Key. TTL 24 h. */
  idempotency: (userId: string, routeId: string, key: string) =>
    accountingKeyspace.key('idem', userId, routeId, key),
};
