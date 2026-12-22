import { isSuperAdmin } from '@farmx/common/auth';
import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { Cradle } from '@fastify/awilix';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import Joi from 'joi';

import { emitVendorEvent } from '../../adapters/events.js';
import { ADMIN_VENDORS_TAG, AUTH_ADMIN, AUTH_VENDOR, VENDOR_PORTAL_TAG, docOf } from '../../docs/shared.js';
import { type Caller, type VendorCaller, admin, adminWrite, callerOf, vendor, vendorCallerOf } from '../../middleware/guards.js';
import { ID, REASON } from '../../middleware/http.js';
import { actorOf, conflict, found } from '../../shared/helpers.js';
import type { RegistryRow } from './applications.repository.js';

const CHECKS = ['GSTIN', 'CIN', 'PAN', 'DRUG_LICENCE', 'FSSAI', 'OTHER'] as const;

/**
 * D-79 #111 registry checks of a live vendor (the monthly REGISTRY_CHECK task): staff record where
 * they checked, when and the result; another person signs it off (409 SOD_VIOLATION). The vendor
 * sees signed-off results; an unsigned one shows as PENDING.
 */
export class VendorRegistry {
  constructor(private readonly deps: Pick<Cradle, 'applicationsRepository' | 'profilesService' | 'runInTransaction' | 'auditService'>) {}

  private staffView(r: RegistryRow) {
    return { id: r.id, vendorId: r.vendorId, check: r.check, source: r.source, result: r.result, note: r.note, checkedAt: r.checkedAt, enteredBy: r.enteredBy, signedOffBy: r.signedOffBy, signedOffAt: r.signedOffAt, createdAt: r.createdAt };
  }

  async list(vendorId: string) {
    return (await this.deps.applicationsRepository.vendorRegistryChecks(vendorId)).map((r) => this.staffView(r));
  }

  async add(caller: Caller, body: { vendorId: string; check: string; source: string; result: string; checkedAt: string; note?: string | null }) {
    const row = await this.deps.runInTransaction(async (tx) => {
      await this.deps.profilesService.require(body.vendorId, tx);
      const r = await this.deps.applicationsRepository.addRegistryCheck(tx, {
        vendorId: body.vendorId,
        check: body.check,
        source: body.source,
        result: body.result,
        note: body.note ?? null,
        checkedAt: new Date(body.checkedAt),
        enteredBy: caller.userId,
      });
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'vendor.registry_checked', targetType: 'profile', targetId: body.vendorId, after: { checkId: r.id, check: body.check, result: body.result } });
      return r;
    });
    return this.staffView(row);
  }

  async signOff(caller: Caller, checkId: string, reason: string) {
    const row = await this.deps.runInTransaction(async (tx) => {
      const check = found(await this.deps.applicationsRepository.registryCheck(checkId, tx), 'Registry check');
      if (check.vendorId === null) throw conflict('BAD_STATUS', 'This check belongs to an application; sign it off there');
      if (check.enteredBy === caller.userId && !isSuperAdmin(caller)) throw conflict('SOD_VIOLATION', 'You recorded this check; another person signs it off');
      if (!(await this.deps.applicationsRepository.signOffRegistryCheck(tx, checkId, caller.userId))) throw conflict('BAD_STATUS', 'Already signed off');
      await this.deps.auditService.record(tx, actorOf(caller), { action: 'vendor.registry_signed_off', targetType: 'profile', targetId: check.vendorId, after: { checkId }, reason });
      const result = check.result === 'PASS' ? 'passed' : check.result === 'FAIL' ? 'failed' : 'is pending';
      await emitVendorEvent(
        tx,
        'vendor.notice.v1',
        {
          vendorId: check.vendorId,
          kind: 'registry_result',
          permission: 'vendor_portal.view',
          ref: check.id,
          key: `registry:${check.id}`,
          vars: { title: `Registry check ${check.check} ${result}`, body: `Checked on ${check.source}.`, link: '/licences', high: check.result === 'FAIL' ? 1 : 0 },
        },
        check.id,
      );
      return (await this.deps.applicationsRepository.registryCheck(checkId, tx)) ?? check;
    });
    return this.staffView(row);
  }

  /** P4 scorecard: PASS vs PASS + FAIL among signed-off checks in [from, to). */
  async passCounts(vendorId: string, from: Date, to: Date): Promise<{ passed: number; decided: number }> {
    const c = await this.deps.applicationsRepository.registryResultCounts(vendorId, from, to);
    return { passed: c.PASS ?? 0, decided: (c.PASS ?? 0) + (c.FAIL ?? 0) };
  }

  /** #111 for the vendor (its own checks only). */
  async vendorList(vc: VendorCaller) {
    return (await this.deps.applicationsRepository.vendorRegistryChecks(vc.vendorId)).map((r) => ({
      checkId: r.id,
      check: r.check,
      source: r.source,
      result: r.signedOffAt === null ? 'PENDING' : r.result,
      checkedAt: r.checkedAt,
    }));
  }
}

const reg = (req: FastifyRequest) => req.diScope.resolve('vendorRegistry');
const staff = docOf(ADMIN_VENDORS_TAG, AUTH_ADMIN);
const vdoc = docOf(VENDOR_PORTAL_TAG, AUTH_VENDOR);
const row = Joi.object({
  id: Joi.string(),
  vendorId: Joi.string(),
  check: Joi.string().valid(...CHECKS),
  source: Joi.string(),
  result: Joi.string().valid('PASS', 'FAIL', 'PENDING'),
  note: Joi.string().allow(null),
  checkedAt: Joi.date(),
  enteredBy: Joi.string().allow(null),
  signedOffBy: Joi.string().allow(null),
  signedOffAt: Joi.date().allow(null),
});
const D = {
  list: staff('Vendor registry checks', 'Monthly GST / MCA / drug-licence checks of one vendor (newest first, 100).', 'vendors.view', Joi.array().items(row), { errors: [422] }),
  add: staff('Record a vendor registry check', 'Where you checked, when and the result (monthly task #111). Another person signs it off.', 'vendors.kyc_review', row, { status: 201, write: true }),
  signOff: staff('Sign off a vendor registry check', 'Not the person who recorded it (409 SOD_VIOLATION). The vendor is told the result.', 'vendors.approve', row, { write: true }),
  vendorList: vdoc(
    'Registry checks (#111)',
    'Monthly GST / MCA / drug-licence results with source and time; PENDING until FarmX signs it off.',
    'vendor_portal.view',
    Joi.array().items(Joi.object({ checkId: Joi.string(), check: Joi.string(), source: Joi.string(), result: Joi.string().valid('PASS', 'FAIL', 'PENDING'), checkedAt: Joi.date() })),
    { errors: [403] },
  ),
};

/** Mounted at `/admin/vendors/registry-checks`. */
export const vendorRegistryAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { vendorId: string } }>('/', { schema: { querystring: Joi.object({ vendorId: ID.required() }), ...routeDocs(D.list) }, preHandler: admin('vendors.view') }, async (req) =>
    ok(await reg(req).list(req.query.vendorId)),
  );
  app.post<{ Body: { vendorId: string; check: string; source: string; result: string; checkedAt: string; note?: string | null } }>(
    '/',
    {
      schema: {
        body: Joi.object({
          vendorId: ID.required(),
          check: Joi.string()
            .valid(...CHECKS)
            .required(),
          source: Joi.string().trim().min(3).max(200).required(),
          result: Joi.string().valid('PASS', 'FAIL', 'PENDING').required(),
          checkedAt: Joi.date().iso().max('now').required(),
          note: Joi.string().trim().max(500).allow(null, ''),
        }),
        ...routeDocs(D.add),
      },
      preHandler: adminWrite('vendors.kyc_review'),
    },
    async (req, reply) => reply.code(201).send(ok(await reg(req).add(callerOf(req), req.body))),
  );
  app.post<{ Params: { checkId: string }; Body: { reason: string } }>(
    '/:checkId/sign-off',
    { schema: { params: Joi.object({ checkId: ID.required() }), body: Joi.object({ reason: REASON.required() }), ...routeDocs(D.signOff) }, preHandler: adminWrite('vendors.approve') },
    async (req) => ok(await reg(req).signOff(callerOf(req), req.params.checkId, req.body.reason)),
  );
};

/** Mounted at `/vendor/licences/registry-checks`. */
export const vendorRegistryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { schema: routeDocs(D.vendorList), preHandler: vendor('vendor_portal.view') }, async (req) => ok(await reg(req).vendorList(vendorCallerOf(req))));
};
