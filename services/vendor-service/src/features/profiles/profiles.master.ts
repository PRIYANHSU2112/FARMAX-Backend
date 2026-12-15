import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { actorOf } from '../../shared/helpers.js';

const TTL = 600;

interface CategoryNode {
  id: string;
  name: string;
  parentId: string | null;
  depth: number;
  children?: CategoryNode[];
}
export interface MasterCategory {
  code: string;
  label: string;
  parent: string | null;
  depth: number;
}

/** catalog tree → flat list in tree order (parents first). Exported for tests. */
export const flattenCategories = (nodes: readonly CategoryNode[]): MasterCategory[] =>
  nodes.flatMap((n) => [{ code: n.id, label: n.name, parent: n.parentId, depth: n.depth }, ...flattenCategories(n.children ?? [])]);
/** WmsWarehouse status → node status shown to vendors (#16). */
const NODE_STATUS: Record<string, string> = { ACTIVE: 'OPEN', SETUP: 'CLOSED', SUSPENDED: 'DEGRADED', CLOSED: 'CLOSED' };

/**
 * D-79 master data #16–20. Categories, territories and nodes come from their owners (catalog,
 * farm, warehouse), cached 10 min in redis-cache; document types and reason codes are vendor-service
 * tables staff maintain here (audited).
 */
export class VendorMaster {
  constructor(private readonly deps: Pick<Cradle, 'profilesRepository' | 'upstreams' | 'redis' | 'logger' | 'runInTransaction' | 'auditService'>) {}

  private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    try {
      const hit = await this.deps.redis.get(key);
      if (hit !== null) return JSON.parse(hit) as T;
    } catch (err) {
      this.deps.logger.warn({ err }, 'master cache unavailable');
    }
    const value = await load();
    await this.deps.redis.set(key, JSON.stringify(value), 'EX', TTL).catch(() => undefined);
    return value;
  }

  /** #17 catalogue categories as one flat list (code = category id, parent = parent id), tree order. */
  categories(): Promise<MasterCategory[]> {
    return this.cached('vendor:master:categories:v2', async () => flattenCategories(await this.deps.upstreams.call<CategoryNode[]>('catalog', 'GET', '/catalog/categories')));
  }

  /** #18 documents, licences and certifications asked for (optionally for one category); `code` = key. */
  async documentTypes(categoryId?: string) {
    const rows = await this.deps.profilesRepository.documentTypes();
    return (categoryId === undefined ? rows : rows.filter((r) => r.categoryIds.length === 0 || r.categoryIds.includes(categoryId))).map((r) => ({ code: r.key, ...r }));
  }

  /**
   * #19 territories (farm-service) as one flat list: each territory (`code` = farm territory code,
   * the value leads and territory offers match on) followed by its mandals (`parent` = territory code).
   */
  territories(): Promise<{ code: string; label: string; parent: string | null; district: string }[]> {
    return this.cached('vendor:master:territories:v2', async () => {
      const tree = await this.deps.upstreams.call<{ code: string; name: string; districtName: string; mandals: { mandalKey: string; name: string }[] }[]>('farm', 'GET', '/internal/farms/geo/territories');
      return tree.flatMap((t) => [
        { code: t.code, label: t.districtName === t.name || t.districtName === '' ? t.name : `${t.name} (${t.districtName})`, parent: null, district: t.districtName },
        ...t.mandals.map((m) => ({ code: m.mandalKey, label: m.name, parent: t.code, district: t.districtName })),
      ]);
    });
  }

  /** #20 reason codes by type. */
  async reasonCodes(type?: string) {
    return this.deps.profilesRepository.reasonCodes(type);
  }

  /** #16 nodes with a status. `failoverNodeId` is not modelled yet (null, Future). */
  nodes() {
    return this.cached('vendor:master:nodes', async () => {
      const out: { id: string; code: string; name: string; type: string; status: string; city: string | null; district: string | null; failoverNodeId: null }[] = [];
      let after: string | null = null;
      do {
        const q: string = after === null ? '' : `&after=${after}`;
        const page: { docs: { id: string; code: string; name: string; type: string; status: string; city: string | null; district: string | null }[]; nextAfter: string | null } =
          await this.deps.upstreams.call('warehouse', 'GET', `/internal/wms/warehouses/search-docs?kind=warehouse&limit=200${q}`);
        for (const w of page.docs) out.push({ id: w.id, code: w.code, name: w.name, type: w.type, status: NODE_STATUS[w.status] ?? 'CLOSED', city: w.city, district: w.district, failoverNodeId: null });
        after = page.nextAfter;
      } while (after !== null && out.length < 2_000);
      return out;
    });
  }

  async allDocumentTypes() {
    return this.deps.profilesRepository.allDocumentTypes();
  }

  upsertDocumentType(
    caller: Caller,
    key: string,
    body: { label: string; kind: string; categoryIds: string[]; mandatory: boolean; requiresExpiry: boolean; active: boolean; sortOrder: number; reason: string },
  ) {
    const { reason, ...data } = body;
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.profilesRepository.upsertDocumentType(tx, key, data);
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'master.document_type_saved', targetType: 'master', targetId: `document_type:${key}`, after: { key, ...data }, reason });
      return row;
    });
  }

  upsertReasonCode(caller: Caller, type: string, code: string, body: { label: string; active: boolean; sortOrder: number; reason: string }) {
    const { reason, ...data } = body;
    return this.deps.runInTransaction(async (tx) => {
      const row = await this.deps.profilesRepository.upsertReasonCode(tx, type, code, data);
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'master.reason_code_saved', targetType: 'master', targetId: `reason_code:${type}:${code}`.slice(0, 64), after: { type, code, ...data }, reason });
      return row;
    });
  }
}
