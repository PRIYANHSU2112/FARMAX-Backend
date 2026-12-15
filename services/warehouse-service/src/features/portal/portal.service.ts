import { NotFoundError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import { stateName } from '../warehouses/index.js';

/**
 * Which portal screens have a backend yet (the sidebar hides or greys the rest). Flipped on as
 * each D-56 phase ships; the dashboard (W1) and floor modules are out of scope for now.
 */
export const MODULES = {
  multiWarehouse: true,
  serviceAreas: true,
  storage: true,
  team: true,
  docks: true,
  calendar: true,
  storageRules: true,
  stockStats: true,
  orders: true,
  dashboard: true,
  putaway: true,
} as const;

const PIN = /^[1-9]\d{5}$/;
/** GST invoice number, e.g. FX/2627/0000123 (order-service is asked only for this shape). */
const INVOICE_NO = /^[A-Z0-9]{1,8}\/\d{4}\/\d{1,7}$/i;

export interface SearchResult {
  type:
    | 'warehouse'
    | 'pin'
    | 'bin'
    | 'sku'
    | 'batch'
    | 'unit'
    | 'receipt'
    | 'restock'
    | 'transfer'
    | 'gate_shipment'
    | 'gate_entry'
    | 'gate_pass'
    | 'grn'
    | 'po'
    | 'asn'
    | 'receiving'
    | 'order'
    | 'vehicle'
    | 'invoice';
  id: string;
  title: string;
  subtitle: string;
  /** null for a SKU (stocked in several warehouses). */
  warehouseId: string | null;
}

/** Panel API path (under `/v1/wms`) a scan or search hit opens. */
const ROUTES: Partial<Record<SearchResult['type'], (id: string) => string>> = {
  bin: (id) => `/storage/bins/${id}`,
  sku: (id) => `/stock/products/${id}`,
  batch: (id) => `/stock/batches/${id}`,
  unit: (id) => `/stock/units/${encodeURIComponent(id)}`,
  receipt: (id) => `/stock/receipts/${id}`,
  grn: (id) => `/stock/receipts/${id}`,
  restock: (id) => `/stock/restock-requests/${id}`,
  po: (id) => `/stock/restock-requests/${id}`,
  transfer: (id) => `/stock/transfers/${id}`,
  receiving: (id) => `/receiving/${id}`,
  gate_shipment: (id) => `/gate/shipments/${id}`,
  gate_entry: (id) => `/gate/entries/${id}`,
  gate_pass: (id) => `/gate/entries/${id}`,
  asn: (id) => `/gate/asns/${id}`,
  order: (id) => `/fulfilment/shipments/${id}`,
  invoice: (id) => `/fulfilment/shipments/${id}`,
  vehicle: (id) => `/dispatch/vehicles/${id}`,
};

/** The document number a hit stands for: last word of the title, or the first part of the subtitle. */
const codesOf = (h: SearchResult) =>
  [h.title.split(' ').at(-1), h.subtitle.split(' · ')[0]].map((s) => s?.toUpperCase());

export interface ScanResult {
  kind: string;
  id: string;
  route: string;
  warehouseId: string | null;
}

/** The portal shell (D-56): who am I, which warehouses, header search. */
export class PortalService {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'warehousesService'
      | 'serviceAreasService'
      | 'authClient'
      | 'stockQueries'
      | 'storageService'
      | 'gateEntries'
      | 'receivingService'
      | 'fulfilmentQueries'
      | 'dispatchService'
      | 'labelsService'
      | 'orderClient'
      | 'teamRepository'
      | 'calendarService'
    >,
  ) {}

  /**
   * After login: profile, the warehouses the user may open (with their permissions there), the
   * default one, and the enabled modules. An empty `warehouses` list = "no warehouse access yet".
   */
  async me(caller: Caller, roles: readonly string[]) {
    const { warehousesService, authClient } = this.deps;
    const [rows, contacts, profile] = await Promise.all([
      warehousesService.visible(caller.access.scope('warehouse.view')),
      authClient.contacts([caller.userId]),
      // Preferences are optional: the shell still opens when auth-service is slow.
      authClient.panelProfile(caller.userId).catch(() => null),
    ]);
    const contact = contacts.get(caller.userId);
    const warehouses = rows
      .sort((a, b) =>
        a.type === b.type ? a.code.localeCompare(b.code) : a.type === 'MOTHER' ? -1 : 1,
      )
      .map((w) => ({
        id: w.id,
        code: w.code,
        name: w.name,
        type: w.type,
        status: w.status,
        city: w.city,
        stateName: stateName(w.stateCode),
        permissions: caller.access.keysAt(w.id),
      }));
    const live = warehouses.filter((w) => w.status === 'ACTIVE' || w.status === 'LIMITED');
    const fullName = contact?.fullName ?? null;
    // The saved default is used only while the user can still open that warehouse.
    const saved = profile?.preferences.defaultWarehouseId ?? null;
    const defaultWarehouseId = (live.find((w) => w.id === saved) ?? live[0] ?? warehouses[0])?.id ?? null;
    const staff = defaultWarehouseId === null ? null : await this.staffFacts(defaultWarehouseId, caller.userId);
    return {
      user: {
        id: caller.userId,
        fullName,
        email: contact?.email ?? null,
        initials:
          fullName
            ?.split(/\s+/)
            .filter((p) => p !== '')
            .slice(0, 2)
            .map((p) => p.charAt(0).toUpperCase())
            .join('') ?? null,
        roles,
        employeeCode: profile?.employeeCode ?? null,
        jobTitle: staff?.jobTitle ?? null,
        shift: staff?.shift ?? null,
      },
      canSeeAll: caller.access.isGlobal('warehouse.view'),
      warehouses,
      defaultWarehouseId,
      preferences: profile?.preferences ?? null,
      modules: MODULES,
    };
  }

  /** D-78 C53: job title + shift at the default warehouse (warehouse team facts). */
  private async staffFacts(warehouseId: string, userId: string) {
    const [p, shifts] = await Promise.all([
      this.deps.teamRepository.profile(warehouseId, userId),
      this.deps.calendarService.shiftsNow(warehouseId),
    ]);
    const s = p?.shiftId === null || p?.shiftId === undefined ? undefined : shifts.get(p.shiftId);
    return {
      jobTitle: p?.jobTitle ?? null,
      shift: s === undefined || p?.shiftId == null ? null : { id: p.shiftId, name: s.name, startsAt: s.startsAt, endsAt: s.endsAt, onNow: s.onNow },
    };
  }

  /**
   * Header search ("Search SKU, batch or product"): warehouses by code, name or city; a 6-digit
   * query also lists who serves that PIN; bins by code; stock hits (SKU, batch, unit QR, CN / RT,
   * restock RST, transfer TR). D-74: GRN, PO, ASN, RCV, orders / shipments, dispatch vehicles and
   * invoices (order-service, 150 ms, only for an invoice-shaped query; skipped on error).
   */
  async search(caller: Caller, q: string): Promise<SearchResult[]> {
    const { warehousesService, serviceAreasService, stockQueries, storageService } = this.deps;
    const scope = caller.access.scope('warehouse.view');
    const [warehouses, coverage, bins, stock, gate] = await Promise.all([
      warehousesService.search(q, scope, 10),
      PIN.test(q) ? serviceAreasService.coverage(caller, q) : Promise.resolve([]),
      q.length >= 2 ? storageService.binsByCode(scope, q, 5) : Promise.resolve([]),
      q.length >= 2 ? stockQueries.search(caller, q) : Promise.resolve([]),
      // D-62: inbound shipments, vehicles at the gate, gate passes (+ D-74 ASNs).
      this.deps.gateEntries.search(caller, q),
    ]);
    const [receivings, orders, vehicles, invoices] = await Promise.all([
      this.deps.receivingService.headerSearch(caller, q),
      this.deps.fulfilmentQueries.searchShipments(caller, { q }),
      this.vehicles(caller, q),
      this.invoices(caller, q),
    ]);
    return [
      ...warehouses.map((w) => ({
        type: 'warehouse' as const,
        id: w.id,
        title: `${w.name} (${w.code})`,
        subtitle: `${w.city}, ${stateName(w.stateCode) ?? w.stateCode} · ${w.status}`,
        warehouseId: w.id,
      })),
      ...coverage.map((c) => ({
        type: 'pin' as const,
        id: `${q}:${c.warehouseId}`,
        title: `PIN ${q} → ${c.name} (${c.code})`,
        subtitle: `Rank ${String(c.priorityRank)}${c.routable ? '' : ' · not routable now'}`,
        warehouseId: c.warehouseId,
      })),
      ...bins.map((b) => ({
        type: 'bin' as const,
        id: b.id,
        title: `Bin ${b.code}`,
        subtitle: warehouses.find((w) => w.id === b.warehouseId)?.code ?? 'Bin',
        warehouseId: b.warehouseId,
      })),
      ...stock.map((h) => ({ ...h, type: h.type as SearchResult['type'] })),
      ...gate,
      ...receivings,
      ...orders.map((s) => ({
        type: 'order' as const,
        id: s.id,
        title: s.shipmentNo,
        subtitle: `${s.orderNo} · ${s.status}`,
        warehouseId: s.warehouseId,
      })),
      ...vehicles,
      ...invoices,
    ];
  }

  /**
   * Scan button (D-74): a unit / label QR, vendor barcode or GTIN (label resolver), else an exact
   * bin code or document number (CN, GRN, PO, RCV, RST, TR, INB, GE, gate pass, shipment, order,
   * invoice) from the header search. 404 when nothing the caller may see matches.
   */
  async scan(caller: Caller, code: string): Promise<ScanResult> {
    const c = code.trim();
    const label = await this.deps.labelsService.resolve(caller, c).catch((e: unknown) => {
      if (e instanceof NotFoundError) return null;
      throw e;
    });
    if (label !== null) {
      if (label.kind === 'UNIT')
        return {
          kind: 'unit',
          id: label.code,
          route: `/stock/units/${encodeURIComponent(label.code)}`,
          warehouseId: label.warehouseId,
        };
      if (label.kind === 'PARENT_LABEL')
        return {
          kind: 'label',
          id: label.code,
          route: `/labels/${encodeURIComponent(label.code)}`,
          warehouseId: label.warehouseId,
        };
      return {
        kind: 'product',
        id: label.variantId,
        route: `/stock/products/${label.variantId}`,
        warehouseId: null,
      };
    }
    const up = c.toUpperCase();
    const hit =
      c.length < 2
        ? undefined
        : (await this.search(caller, c)).find((h) => h.type !== 'sku' && codesOf(h).includes(up));
    const route = hit === undefined ? undefined : ROUTES[hit.type];
    if (hit === undefined || route === undefined) throw new NotFoundError('Code');
    return { kind: hit.type, id: hit.id, route: route(hit.id), warehouseId: hit.warehouseId };
  }

  private async vehicles(caller: Caller, q: string): Promise<SearchResult[]> {
    const reg = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (reg.length < 4 || !caller.access.holdsAnywhere('fulfilment.view')) return [];
    const rows = await this.deps.dispatchService.vehicles(caller, { q: reg });
    return rows.slice(0, 5).map((v) => ({
      type: 'vehicle' as const,
      id: v.id,
      title: `Vehicle ${v.regNo}`,
      subtitle: `Fleet · ${v.status}`,
      warehouseId: v.warehouseId,
    }));
  }

  private async invoices(caller: Caller, q: string): Promise<SearchResult[]> {
    if (!INVOICE_NO.test(q)) return [];
    const inv = await this.deps.orderClient.invoiceLookup(q.toUpperCase());
    if (inv === null) return [];
    const ships = await this.deps.fulfilmentQueries.searchShipments(caller, {
      orderId: inv.orderId,
    });
    const s = ships.find((x) => x.id === inv.shipmentId) ?? ships[0];
    return s === undefined
      ? []
      : [
          {
            type: 'invoice',
            id: s.id,
            title: inv.invoiceNo,
            subtitle: `${inv.orderNo} · ${s.shipmentNo}`,
            warehouseId: s.warehouseId,
          },
        ];
  }
}
