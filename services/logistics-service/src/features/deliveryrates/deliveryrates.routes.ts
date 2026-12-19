import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';

import { callerOf, globalRead, globalWrite } from '../../middleware/guards.js';
import type {
  BulkInput,
  CardInput,
  CostInput,
  CourierZoneInput,
  SimulateInput,
  VehicleTypeInput,
} from './deliveryrates.admin.js';
import { deliveryRatesDocs as D } from './deliveryrates.docs.js';
import * as V from './deliveryrates.validation.js';

const VIEW = 'delivery_rates.view';
const MANAGE = 'delivery_rates.manage';
const APPROVE = 'delivery_rates.approve';

interface Id {
  Params: { id: string };
}
interface Body<T> {
  Body: T;
}
type Edit = { expectedVersion: number } & Record<string, unknown>;

/** Admin panel `/admin/logistics/delivery-rates/*` (D-80; GLOBAL keys). */
export const deliveryRatesRoutes: FastifyPluginAsync = async (app) => {
  const s = () => app.diContainer.resolve('deliveryRatesAdminService');
  const r = (key: string) => ({ preHandler: globalRead(key) });
  const w = (key: string) => ({ preHandler: globalWrite(key) });

  // Vehicle types
  app.get('/vehicle-types', { schema: routeDocs(D.vehicleTypes), ...r(VIEW) }, async () =>
    ok(await s().vehicleTypes()),
  );
  app.post<Body<VehicleTypeInput>>(
    '/vehicle-types',
    { schema: { ...V.createVehicleTypeBody, ...routeDocs(D.createVehicleType) }, ...w(MANAGE) },
    async (req, reply) =>
      reply.code(201).send(ok(await s().createVehicleType(callerOf(req), req.body))),
  );
  app.patch<Id & Body<Edit>>(
    '/vehicle-types/:id',
    { schema: { ...V.updateVehicleTypeBody, ...routeDocs(D.updateVehicleType) }, ...w(MANAGE) },
    async (req) => ok(await s().updateVehicleType(callerOf(req), req.params.id, req.body)),
  );

  // Running costs
  app.get('/costs', { schema: routeDocs(D.costs), ...r(VIEW) }, async () => ok(await s().costs()));
  app.post<Body<CostInput>>(
    '/costs',
    { schema: { ...V.createCostBody, ...routeDocs(D.createCost) }, ...w(MANAGE) },
    async (req, reply) => reply.code(201).send(ok(await s().createCost(callerOf(req), req.body))),
  );
  app.patch<Id & Body<Edit>>(
    '/costs/:id',
    { schema: { ...V.updateCostBody, ...routeDocs(D.updateCost) }, ...w(MANAGE) },
    async (req) => ok(await s().updateCost(callerOf(req), req.params.id, req.body)),
  );
  app.delete<Id & { Querystring: { expectedVersion: number } }>(
    '/costs/:id',
    { schema: { ...V.deleteByVersion, ...routeDocs(D.deleteCost) }, ...w(MANAGE) },
    async (req) =>
      ok(await s().deleteCost(callerOf(req), req.params.id, req.query.expectedVersion)),
  );

  // Buyer rate cards
  app.get('/cards', { schema: routeDocs(D.cards), ...r(VIEW) }, async () => ok(await s().cards()));
  app.post<Body<CardInput>>(
    '/cards',
    { schema: { ...V.createCardBody, ...routeDocs(D.createCard) }, ...w(MANAGE) },
    async (req, reply) => reply.code(201).send(ok(await s().createCard(callerOf(req), req.body))),
  );
  app.patch<Id & Body<Edit>>(
    '/cards/:id',
    { schema: { ...V.updateCardBody, ...routeDocs(D.updateCard) }, ...w(MANAGE) },
    async (req) => ok(await s().updateCard(callerOf(req), req.params.id, req.body)),
  );
  app.delete<Id & { Querystring: { expectedVersion: number } }>(
    '/cards/:id',
    { schema: { ...V.deleteByVersion, ...routeDocs(D.deleteCard) }, ...w(MANAGE) },
    async (req) =>
      ok(await s().deleteCard(callerOf(req), req.params.id, req.query.expectedVersion)),
  );

  // Courier zones + bulk card
  app.get('/courier', { schema: routeDocs(D.courier), ...r(VIEW) }, async () =>
    ok(await s().courier()),
  );
  app.put<Body<{ zones: CourierZoneInput[]; expectedVersion: number }>>(
    '/courier',
    { schema: { ...V.courierBody, ...routeDocs(D.replaceCourier) }, ...w(MANAGE) },
    async (req) =>
      ok(await s().replaceCourier(callerOf(req), req.body.zones, req.body.expectedVersion)),
  );
  app.get('/bulk', { schema: routeDocs(D.bulk), ...r(VIEW) }, async () => ok(await s().bulk()));
  app.put<Body<{ rows: BulkInput[]; expectedVersion: number }>>(
    '/bulk',
    { schema: { ...V.bulkBody, ...routeDocs(D.replaceBulk) }, ...w(MANAGE) },
    async (req) =>
      ok(await s().replaceBulk(callerOf(req), req.body.rows, req.body.expectedVersion)),
  );

  // Settings, minimums, fuel
  app.get('/settings', { schema: routeDocs(D.settings), ...r(VIEW) }, async () =>
    ok(await s().settings()),
  );
  app.patch<Body<Edit>>(
    '/settings',
    { schema: { ...V.settingsBody, ...routeDocs(D.updateSettings) }, ...w(MANAGE) },
    async (req) => ok(await s().updateSettings(callerOf(req), req.body as never)),
  );
  app.put<{ Params: { warehouseId: string }; Body: { minFeePaise: number | null } }>(
    '/minimums/:warehouseId',
    { schema: { ...V.minimumBody, ...routeDocs(D.setMinimum) }, ...w(MANAGE) },
    async (req) =>
      ok(await s().setMinimum(callerOf(req), req.params.warehouseId, req.body.minFeePaise)),
  );
  app.get('/fuel-prices', { schema: routeDocs(D.fuelPrices), ...r(VIEW) }, async () =>
    ok(await s().fuelPrices()),
  );
  app.post<Body<{ effectiveOn: string; pricePaise: number }>>(
    '/fuel-prices',
    { schema: { ...V.fuelBody, ...routeDocs(D.addFuelPrice) }, ...w(MANAGE) },
    async (req, reply) => reply.code(201).send(ok(await s().addFuelPrice(callerOf(req), req.body))),
  );
  app.patch<Id & Body<{ pricePaise: number }>>(
    '/fuel-prices/:id',
    { schema: { ...V.fuelEdit, ...routeDocs(D.updateFuelPrice) }, ...w(MANAGE) },
    async (req) => ok(await s().updateFuelPrice(callerOf(req), req.params.id, req.body.pricePaise)),
  );

  // PIN locations + lanes
  app.get<{ Params: { pinCode: string } }>(
    '/pincodes/:pinCode',
    { schema: { ...V.pinParam, ...routeDocs(D.pincode) }, ...r(VIEW) },
    async (req) => ok(await s().pincode(req.params.pinCode)),
  );
  app.put<{
    Params: { pinCode: string };
    Body: {
      latitude: number;
      longitude: number;
      district?: string;
      stateCode?: string;
      reason: string;
    };
  }>(
    '/pincodes/:pinCode',
    { schema: { ...V.pincodeBody, ...routeDocs(D.correctPincode) }, ...w(MANAGE) },
    async (req) => ok(await s().correctPincode(callerOf(req), req.params.pinCode, req.body)),
  );
  app.get<{
    Querystring: {
      warehouseId?: string;
      pinCode?: string;
      estimated?: boolean;
      cursor?: string;
      limit: number;
    };
  }>('/lanes', { schema: { ...V.lanesQuery, ...routeDocs(D.lanes) }, ...r(VIEW) }, async (req) =>
    paginated(await s().lanes(req.query)),
  );
  app.put<{
    Params: { warehouseId: string; pinCode: string };
    Body: { roadKm?: number; deliveryDays?: number; outOfRoutePaise?: number; reason: string };
  }>(
    '/lanes/:warehouseId/:pinCode',
    { schema: { ...V.overrideBody, ...routeDocs(D.setOverride) }, ...w(MANAGE) },
    async (req) =>
      ok(
        await s().setOverride(callerOf(req), req.params.warehouseId, req.params.pinCode, req.body),
      ),
  );
  app.post<{ Params: { warehouseId: string; pinCode: string }; Body: { reason: string } }>(
    '/lanes/:warehouseId/:pinCode/clear-override',
    { schema: { ...V.clearOverrideBody, ...routeDocs(D.clearOverride) }, ...w(MANAGE) },
    async (req) =>
      ok(
        await s().clearOverride(
          callerOf(req),
          req.params.warehouseId,
          req.params.pinCode,
          req.body.reason,
        ),
      ),
  );
  app.post<{ Body: { warehouseId?: string } | undefined }>(
    '/lanes/rebuild',
    { schema: { ...V.rebuildBody, ...routeDocs(D.rebuildLanes) }, ...w(MANAGE) },
    async (req) => ok(await s().rebuildLanes(callerOf(req), req.body?.warehouseId)),
  );

  // Draft, publishes, simulator
  app.get('/draft', { schema: routeDocs(D.draft), ...r(VIEW) }, async () => ok(await s().draft()));
  app.get<{ Querystring: { status?: string; cursor?: string; limit: number } }>(
    '/publishes',
    { schema: { ...V.publishesQuery, ...routeDocs(D.publishes) }, ...r(VIEW) },
    async (req) => paginated(await s().publishes(req.query)),
  );
  app.get<Id>(
    '/publishes/:id',
    { schema: { ...V.idParam, ...routeDocs(D.publish) }, ...r(VIEW) },
    async (req) => ok(await s().publish(req.params.id)),
  );
  app.post<Body<{ reason: string }>>(
    '/publishes',
    { schema: { ...V.requestPublishBody, ...routeDocs(D.requestPublish) }, ...w(MANAGE) },
    async (req, reply) =>
      reply.code(201).send(ok(await s().requestPublish(callerOf(req), req.body.reason))),
  );
  app.post<Id & Body<{ reason?: string } | undefined>>(
    '/publishes/:id/approve',
    { schema: { ...V.approveBody, ...routeDocs(D.approve) }, ...w(APPROVE) },
    async (req) => ok(await s().approve(callerOf(req), req.params.id, req.body?.reason)),
  );
  app.post<Id & Body<{ reason: string }>>(
    '/publishes/:id/reject',
    { schema: { ...V.rejectBody, ...routeDocs(D.reject) }, ...w(APPROVE) },
    async (req) => ok(await s().reject(callerOf(req), req.params.id, req.body.reason)),
  );
  app.post<Id>(
    '/publishes/:id/cancel',
    { schema: { ...V.idParam, ...routeDocs(D.cancel) }, ...w(MANAGE) },
    async (req) => ok(await s().cancel(callerOf(req), req.params.id)),
  );
  app.post<Body<SimulateInput>>(
    '/simulate',
    { schema: { ...V.simulateBody, ...routeDocs(D.simulate) }, ...r(VIEW) },
    async (req) => ok(await s().simulate(req.body)),
  );
};
