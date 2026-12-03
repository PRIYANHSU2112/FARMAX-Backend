import type { Logger } from '@farmx/common/logger';

import type { Manifest, WarehouseClient } from '../../adapters/warehouse-client.js';
import type { WeatherClient } from '../../adapters/weather-client.js';
import type { Driver } from '../../middleware/guards.js';
import { indiaDayStart } from '../../middleware/http.js';
import type { DriversService } from '../drivers/index.js';
import type { SettingsService } from '../settings/index.js';
import { type ShiftsService, shiftView } from '../shifts/index.js';
import type { StatementsService } from '../statements/index.js';
import { DONE, type TripsService, kmBetween } from '../trips/index.js';

interface Deps {
  driversService: DriversService;
  shiftsService: ShiftsService;
  tripsService: TripsService;
  statementsService: StatementsService;
  settingsService: SettingsService;
  warehouseClient: WarehouseClient;
  weatherClient: WeatherClient;
  logger: Logger;
}

const DAY = 86_400_000;

/**
 * Driver home (D-67 §3.1) in one call. Warehouse parts (counters, next pickup, route, recent
 * deliveries) degrade to null / empty when warehouse is unreachable; weather is cached (null on a miss),
 * referral (Future) is null.
 */
export class HomeService {
  constructor(private readonly deps: Deps) {}

  private soft<T>(what: string, p: Promise<T>): Promise<T | null> {
    return p.catch((err: unknown) => {
      this.deps.logger.warn({ err, what }, 'home: part unavailable');
      return null;
    });
  }

  private weatherAt(p: { lat: number; lng: number } | null) {
    return p === null ? Promise.resolve(null) : this.deps.weatherClient.at(p);
  }

  async home(d: Driver) {
    const from = indiaDayStart();
    const [me, shift, trip, counters, recent, geo] = await Promise.all([
      this.deps.driversService.me(d),
      this.deps.shiftsService.openOf(d.driverId),
      this.deps.tripsService.activeOf(d.driverId),
      this.soft(
        'summary',
        this.deps.warehouseClient.summary(d.driverId, from, new Date(from.getTime() + DAY)),
      ),
      this.soft('deliveries', this.deps.warehouseClient.deliveries(d.driverId, { limit: 3 })),
      this.deps.settingsService.get('geo'),
    ]);
    const m: Manifest | null =
      trip === null
        ? null
        : await this.soft('manifest', this.deps.tripsService.manifest(d.driverId, trip.tripId));
    const node =
      m?.warehouse?.lat == null || m.warehouse.lng == null
        ? null
        : { lat: m.warehouse.lat, lng: m.warehouse.lng };
    const here =
      shift?.lastLat == null || shift.lastLng == null
        ? null
        : { lat: Number(shift.lastLat.toString()), lng: Number(shift.lastLng.toString()) };
    const beforeDeparture =
      trip !== null && (trip.status === 'PLANNED' || trip.status === 'LOADING');
    const pending = m?.stops.filter((s) => !DONE.has(s.status)) ?? [];
    return {
      driver: { driverId: me.driverId, name: me.name, photoUrl: me.photoUrl },
      shift: {
        active: shift !== null,
        ...(shift === null ? { shift: null } : { shift: shiftView(shift) }),
        vehicle: me.vehicle,
      },
      node: me.warehouse,
      // Cached per ~11 km cell; null until the first refresh lands (never blocks the home).
      weather: await this.weatherAt(here ?? node),
      counters,
      nextPickup: !beforeDeparture
        ? null
        : {
            tripId: trip.tripId,
            tripNo: trip.tripNo,
            nodeName: m?.warehouse?.name ?? null,
            // Dock slot times are Future.
            slotFrom: null,
            slotTo: null,
            readyAt: trip.plannedDepartAt?.toISOString() ?? null,
            distanceKm:
              node === null || here === null
                ? null
                : Math.round(kmBetween(here, node) * geo.roadFactor * 10) / 10,
            shipperCount: m?.stops.reduce((n, s) => n + s.boxes, 0) ?? null,
            coldShipperCount:
              m?.stops.filter((s) => s.cold).reduce((n, s) => n + s.boxes, 0) ?? null,
            driverResponse: trip.driverResponse,
            canDecline: true,
          },
      route:
        m === null
          ? null
          : {
              tripId: m.tripId,
              done: m.stops.length - pending.length,
              total: m.stops.length,
              stops: pending.slice(0, 3).map((s) => ({
                stopType: 'FARM' as const,
                shipmentId: s.shipmentId,
                name: s.customer.farmName ?? s.customer.name,
                village: s.address.village,
                windowFrom: null,
                windowTo: null,
                boxes: s.boxes,
                cold: s.cold,
                holdActive: s.holdActive,
              })),
            },
      deliveries: recent?.items ?? [],
      earnings: await this.deps.statementsService.homeCard(d.driverId).catch(() => null),
      referral: null,
      eligibility: me.eligibility,
      consentRequired: me.consent.location.required,
    };
  }

  /** Help numbers: my warehouse's dispatcher, support, emergency (settings `contacts`). */
  async contacts(d: Driver) {
    const c = await this.deps.settingsService.get('contacts');
    return {
      dispatcher: d.warehouseId === null ? null : (c.dispatchers[d.warehouseId] ?? null),
      support: c.support,
      emergency: c.emergency,
    };
  }
}
