import Joi from 'joi';

import type { AppApi } from '../../adapters/owners.js';
import type { Item, ToolCall, ToolDef, ToolResult } from '../../adapters/llm.js';
import type { Metrics } from '../../adapters/metrics.js';
import type { SearchCaller } from '../../middleware/guards.js';

/**
 * The assistant's tools (D-70). Names and argument words follow the system prompt verbatim.
 * Schemas use only the strict-mode subset (no min/max/length keywords); Joi below enforces the
 * real limits, because tool input is model output and is checked like any other client input.
 */
const obj = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

export const TOOL_DEFS: readonly ToolDef[] = [
  {
    name: 'search_products',
    description:
      'Search the FarmX catalog. Returns up to 5 products with id, name, brand, prescription_required, price range and their pack sizes (variants with variant_id, price, min/max quantity).',
    parameters: obj({
      query: { type: 'string', description: 'Short English keywords (max 120 characters).' },
    }),
  },
  {
    name: 'show_products',
    description:
      'Show product cards in the app. Use 1 to 5 product ids from search_products results only.',
    parameters: obj({ product_ids: { type: 'array', items: { type: 'string' } } }),
  },
  {
    name: 'add_to_cart',
    description:
      "Add one pack size of a product to the user's cart. Only after the user clearly asked for that product, pack size and quantity. Ids must come from search_products results.",
    parameters: obj({
      product_id: { type: 'string' },
      variant_id: { type: 'string' },
      quantity: { type: 'integer', description: 'Number of packs (1 to 999).' },
    }),
  },
  {
    name: 'my_orders',
    description: "The user's own recent orders with status and total.",
    parameters: obj({
      tab: { type: 'string', enum: ['active', 'completed', 'cancelled'] },
      limit: { type: 'integer', description: '1 to 5.' },
    }),
  },
  {
    name: 'show_button',
    description:
      'Show an action button: CHECKOUT (go to checkout), VET_CALL (talk to a vet), SUPPORT (contact support).',
    parameters: obj({ action: { type: 'string', enum: ['CHECKOUT', 'VET_CALL', 'SUPPORT'] } }),
  },
];

/** UI-only tools: text + only these calls ends the turn without another model call. */
export const DISPLAY_ONLY: ReadonlySet<string> = new Set(['show_products', 'show_button']);

const UUID = Joi.string().guid();
const ARGS: Record<string, Joi.ObjectSchema> = {
  search_products: Joi.object({ query: Joi.string().trim().min(1).max(120).required() }),
  show_products: Joi.object({
    product_ids: Joi.array().items(UUID).min(1).max(5).unique().required(),
  }),
  add_to_cart: Joi.object({
    product_id: UUID.required(),
    variant_id: UUID.required(),
    quantity: Joi.number().integer().min(1).max(999).required(),
  }),
  my_orders: Joi.object({
    tab: Joi.string().valid('active', 'completed', 'cancelled').required(),
    limit: Joi.number().integer().min(1).max(5).required(),
  }),
  show_button: Joi.object({
    action: Joi.string().valid('CHECKOUT', 'VET_CALL', 'SUPPORT').required(),
  }),
};

type Action = 'CHECKOUT' | 'VET_CALL' | 'SUPPORT';
interface ToolArgs {
  query: string;
  product_ids: string[];
  product_id: string;
  variant_id: string;
  quantity: number;
  tab: string;
  limit: number;
  action: Action;
}

export type Block =
  | { type: 'products'; productIds: string[] }
  | { type: 'button'; action: 'CHECKOUT' | 'VET_CALL' | 'SUPPORT' };

/** What search_products returned, as the guards need it (also rebuilt from replayed history). */
interface KnownProduct {
  prescriptionRequired: boolean;
  /** null when the product page could not be read (it can be shown, not added). */
  variants: Map<string, { min: number; max: number | null }> | null;
}

interface SearchedProduct {
  product_id: string;
  prescription_required: boolean;
  variants: { variant_id: string; min_qty: number; max_qty: number | null }[] | null;
}

/** Products the model has seen in the replay window (search_products results only). */
export const knownProducts = (items: readonly Item[]): Map<string, KnownProduct> => {
  const known = new Map<string, KnownProduct>();
  const names = new Map<string, string>();
  for (const item of items) {
    if (item.kind === 'assistant') for (const c of item.calls) names.set(c.id, c.name);
    if (item.kind !== 'results') continue;
    for (const r of item.results) {
      if (r.isError || names.get(r.id) !== 'search_products') continue;
      try {
        const { products } = JSON.parse(r.content) as { products: SearchedProduct[] };
        for (const p of products) remember(known, p);
      } catch {
        // an unreadable old result is simply not trusted
      }
    }
  }
  return known;
};

const remember = (known: Map<string, KnownProduct>, p: SearchedProduct) =>
  known.set(p.product_id, {
    prescriptionRequired: p.prescription_required,
    variants:
      p.variants === null
        ? null
        : new Map(p.variants.map((v) => [v.variant_id, { min: v.min_qty, max: v.max_qty }])),
  });

/** product-service public page: the fields the assistant uses. */
interface ProductPage {
  isPrescriptionRequired: boolean;
  variants: {
    id: string;
    name: string;
    packSize: string;
    packUnit: { label: string } | null;
    mrp: string;
    sellingPrice: string | null;
    minOrderQty: number;
    maxOrderQty: number | null;
    availability?: { inStock: boolean };
  }[];
}

interface OrderSummary {
  orderNo: string;
  status: string;
  paymentStatus: string;
  placedAt: string;
  grandTotal: string;
  itemCount: number;
  firstItemName: string | null;
}

/** Cart-add intent, committed BEFORE the cart call (a retried turn never adds twice). */
export interface Intent {
  variantId: string;
  quantity: number;
  status: 'PENDING' | 'DONE' | 'FAILED';
}

/** The search the tool runs (SearchService.search without query logging). */
export type ProductSearch = (
  caller: SearchCaller,
  q: string,
) => Promise<{
  items: { id: string; title: unknown; subtitle: unknown; facts: Record<string, unknown> }[];
}>;

export interface TurnToolsDeps {
  appApi: AppApi;
  metrics: Metrics;
  search: ProductSearch;
  /** Writes the intent and renews the turn lease; throws LeaseLostError when it is gone. */
  recordIntent: (intent: Intent) => Promise<void>;
  settleIntent: (variantId: string, status: Intent['status']) => Promise<void>;
}

export interface TurnCaller {
  userId: string;
  /** The user's own `Authorization` header (forwarded to order-service). */
  auth: string;
  clientIp: string;
}

const result = (call: ToolCall, value: unknown): ToolResult => ({
  id: call.id,
  content: JSON.stringify(value),
  isError: false,
});
const failure = (call: ToolCall, code: string, message: string): ToolResult => ({
  id: call.id,
  content: JSON.stringify({ error_code: code, message }),
  isError: true,
});

/** One turn's tool runner: guards, UI blocks and cart intents. */
export class TurnTools {
  readonly blocks: Block[] = [];
  cartChanged = false;
  private readonly added = new Set<string>();

  constructor(
    private readonly deps: TurnToolsDeps,
    private readonly caller: TurnCaller,
    private readonly known: Map<string, KnownProduct>,
    private readonly signal: AbortSignal,
  ) {}

  /** Never throws, except LeaseLostError (the turn must stop: another attempt owns it). */
  async exec(call: ToolCall): Promise<ToolResult> {
    const schema = ARGS[call.name];
    if (schema === undefined) return this.count(call, failure(call, 'UNKNOWN_TOOL', call.name));
    const checked = schema.validate(call.args, { abortEarly: true, convert: true });
    if (checked.error !== undefined)
      return this.count(call, failure(call, 'BAD_ARGS', checked.error.message));
    // Joi validated the fields of THIS tool; each branch reads only those.
    const args = checked.value as ToolArgs;
    switch (call.name) {
      case 'search_products':
        return this.count(call, await this.searchProducts(call, args.query));
      case 'show_products':
        return this.count(call, this.showProducts(call, args.product_ids));
      case 'add_to_cart':
        return this.count(call, await this.addToCart(call, args));
      case 'my_orders':
        return this.count(call, await this.myOrders(call, args.tab, args.limit));
      default:
        return this.count(call, this.showButton(call, args.action));
    }
  }

  /** Adds a button once (also used by the service for fixed replies). */
  addButton(action: 'CHECKOUT' | 'VET_CALL' | 'SUPPORT'): void {
    if (!this.blocks.some((b) => b.type === 'button' && b.action === action))
      this.blocks.push({ type: 'button', action });
  }

  private count(call: ToolCall, r: ToolResult): ToolResult {
    this.deps.metrics.assistantToolCalls.inc({
      tool: call.name,
      outcome: r.isError ? 'error' : 'ok',
    });
    return r;
  }

  private async searchProducts(call: ToolCall, query: string): Promise<ToolResult> {
    let hits;
    try {
      hits = (
        await this.deps.search(
          { kind: 'CUSTOMER', userId: this.caller.userId, access: null },
          query,
        )
      ).items;
    } catch {
      return failure(call, 'SEARCH_UNAVAILABLE', 'Search is not available right now');
    }
    const top = hits.slice(0, 5);
    const pages = await Promise.all(
      top.map((h) =>
        this.deps.appApi
          .productPage<ProductPage>(h.id, this.caller.clientIp, this.signal)
          .then((r) => (r.ok ? r.data : null))
          .catch(() => null),
      ),
    );
    const products = top.map((h, i) => {
      const page = pages[i] ?? null;
      const p = {
        product_id: h.id,
        name: h.title,
        brand: h.subtitle,
        prescription_required:
          page?.isPrescriptionRequired ?? h.facts.isPrescriptionRequired === true,
        price_from: h.facts.minPrice ?? null,
        price_to: h.facts.maxPrice ?? null,
        rating: h.facts.ratingAvg ?? null,
        variants:
          page?.variants.map((v) => ({
            variant_id: v.id,
            name: v.name,
            pack_size: `${v.packSize} ${v.packUnit?.label ?? ''}`.trim(),
            price: v.sellingPrice ?? v.mrp,
            mrp: v.mrp,
            min_qty: v.minOrderQty,
            max_qty: v.maxOrderQty,
            in_stock: v.availability?.inStock ?? null,
          })) ?? null,
      };
      remember(this.known, p);
      return p;
    });
    return result(call, { products, more_results: hits.length > top.length });
  }

  private showProducts(call: ToolCall, ids: string[]): ToolResult {
    const unknown = ids.filter((id) => !this.known.has(id));
    if (unknown.length > 0)
      return failure(call, 'UNKNOWN_PRODUCT', 'Use product ids from search_products results only');
    this.blocks.push({ type: 'products', productIds: ids });
    return result(call, { ok: true });
  }

  private showButton(call: ToolCall, action: 'CHECKOUT' | 'VET_CALL' | 'SUPPORT'): ToolResult {
    this.addButton(action);
    return result(call, { ok: true });
  }

  private async addToCart(
    call: ToolCall,
    args: { product_id: string; variant_id: string; quantity: number },
  ): Promise<ToolResult> {
    const product = this.known.get(args.product_id);
    if (product === undefined)
      return failure(call, 'UNKNOWN_PRODUCT', 'Use ids from search_products results only');
    if (product.prescriptionRequired)
      return failure(call, 'RX_REQUIRED', 'Needs a vet prescription: offer VET_CALL instead');
    const variant = product.variants?.get(args.variant_id);
    if (variant === undefined)
      return failure(
        call,
        'UNKNOWN_VARIANT',
        'Use a variant_id of this product from search_products',
      );
    if (args.quantity < variant.min || (variant.max !== null && args.quantity > variant.max))
      return failure(
        call,
        'QTY_LIMIT',
        `Quantity must be between ${String(variant.min)} and ${String(variant.max ?? 999)}`,
      );
    if (this.added.has(args.variant_id))
      return failure(call, 'ALREADY_ADDED', 'This pack was already added in this reply');

    // Intent first (committed, lease fenced): a crash after this point never adds twice.
    await this.deps.recordIntent({
      variantId: args.variant_id,
      quantity: args.quantity,
      status: 'PENDING',
    });
    this.added.add(args.variant_id);
    let res;
    try {
      res = await this.deps.appApi.addToCart<{ itemCount: number; line: { qty: number } | null }>(
        this.caller.auth,
        { variantId: args.variant_id, qty: args.quantity },
        this.signal,
      );
    } catch {
      // Unknown outcome: the intent stays PENDING; never retried.
      return failure(
        call,
        'CART_UNCONFIRMED',
        'Could not confirm. Ask the user to check the cart.',
      );
    }
    if (!res.ok) {
      await this.deps.settleIntent(args.variant_id, 'FAILED');
      return failure(call, res.code, res.message);
    }
    await this.deps.settleIntent(args.variant_id, 'DONE');
    this.cartChanged = true;
    return result(call, {
      ok: true,
      added_quantity: args.quantity,
      quantity_in_cart: res.data.line?.qty ?? null,
      cart_item_count: res.data.itemCount,
    });
  }

  private async myOrders(call: ToolCall, tab: string, limit: number): Promise<ToolResult> {
    let res;
    try {
      res = await this.deps.appApi.myOrders<OrderSummary[]>(
        this.caller.auth,
        { tab, limit },
        this.signal,
      );
    } catch {
      return failure(call, 'ORDERS_UNAVAILABLE', 'Orders are not available right now');
    }
    if (!res.ok) return failure(call, res.code, res.message);
    // Compact on purpose: no address, phone or payment ids reach the model.
    return result(call, {
      orders: res.data.map((o) => ({
        order_no: o.orderNo,
        status: o.status,
        payment_status: o.paymentStatus,
        placed_at: o.placedAt,
        total: o.grandTotal,
        item_count: o.itemCount,
        first_item: o.firstItemName,
      })),
    });
  }
}
