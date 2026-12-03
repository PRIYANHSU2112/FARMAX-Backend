import type { Grants } from '../adapters/auth.js';

/** Every warehouse (GLOBAL grant) or exactly these ids. */
export type WarehouseScope = 'ALL' | readonly string[];

/**
 * A staff caller's grants (D-56 shape): GLOBAL keys work everywhere, WAREHOUSE keys at their
 * warehouse only. Search turns them into OpenSearch filters (never post-filters).
 */
export class Access {
  private readonly global: ReadonlySet<string>;
  private readonly scoped: ReadonlyMap<string, ReadonlySet<string>>;

  constructor(grants: Grants) {
    this.global = new Set(grants.permissions);
    this.scoped = new Map(
      Object.entries(grants.warehouses).map(([id, keys]) => [id, new Set(keys)] as const),
    );
  }

  /** Held globally (central administration). */
  isGlobal(key: string): boolean {
    return this.global.has(key);
  }

  holdsAnywhere(key: string): boolean {
    if (this.global.has(key)) return true;
    for (const keys of this.scoped.values()) if (keys.has(key)) return true;
    return false;
  }

  /** Where `key` applies: everywhere, or the listed warehouses (empty = nowhere). */
  scope(key: string): WarehouseScope {
    if (this.global.has(key)) return 'ALL';
    return [...this.scoped].filter(([, keys]) => keys.has(key)).map(([id]) => id);
  }
}
