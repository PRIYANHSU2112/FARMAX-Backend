import type { Cradle } from '@fastify/awilix';

import type { SagaKind, StepCtx } from '../sagas/index.js';
import { found } from '../../shared/helpers.js';

type Deps = Pick<Cradle, 'upstreams' | 'profilesService' | 'tasksService' | 'runInTransaction' | 'applicationsRepository' | 'auditService'>;

/**
 * APPLICATION (sourceId = applicationId; started by the approver):
 *  1 warehouse vendor by-source `app:<id>` (create / reactivate) → the vendor id
 *  2 profile create / reactivate (same id) from the reviewer-typed KYC; licences → staff entry task
 *  3 ads advertiser by-vendor (create / reactivate)
 *  4 auth invite `app:<id>:<runNo>` (email only on the first insert of that key; a new run = a new invite)
 * Done → APPROVED. Rolled back → IN_REVIEW (only what this saga created is undone; nothing is deleted).
 */
export const applicationKind = (deps: Deps): SagaKind => {
  const key = (ctx: StepCtx) => `app:${ctx.saga.sourceId}`;
  const appOf = async (ctx: StepCtx) => found(await deps.applicationsRepository.find(ctx.saga.sourceId), 'Application');
  const vendorOf = (ctx: StepCtx) => String(ctx.results.warehouse_vendor?.vendorId);
  const actor = (ctx: StepCtx) => ({ userId: ctx.actorUserId, ip: null, requestId: null });
  return {
    steps: [
      {
        name: 'warehouse_vendor',
        async run(ctx) {
          const app = await appOf(ctx);
          const out = await deps.upstreams.call<{ vendorId: string; created: boolean }>('warehouse', 'PUT', `/internal/wms/vendors/by-source/${key(ctx)}`, {
            name: app.companyName.slice(0, 120),
            gstin: app.kycGstin ?? app.gstin,
            phone: app.mobile,
            email: app.companyEmail,
            actorUserId: ctx.actorUserId,
          });
          return { result: out };
        },
        async undo(ctx, result) {
          if (result.created !== true) return;
          await deps.upstreams.call('warehouse', 'POST', `/internal/wms/vendors/${String(result.vendorId)}/deactivate`, { sourceKey: key(ctx), actorUserId: ctx.actorUserId });
        },
      },
      {
        name: 'profile',
        async run(ctx) {
          const vendorId = vendorOf(ctx);
          const app = await appOf(ctx);
          const wms = await deps.upstreams.call<{ id: string; code: string }>('warehouse', 'GET', `/internal/wms/vendors/${vendorId}`);
          const certs = (await deps.applicationsRepository.documents(app.id)).filter((d) => d.kind === 'CERTIFICATION' && d.status === 'ACCEPTED');
          return deps.runInTransaction(async (tx) => {
            const { created } = await deps.profilesService.createOrReactivate(
              tx,
              {
                id: vendorId,
                code: wms.code,
                tradeName: app.companyName.slice(0, 120),
                legalName: app.legalName,
                gstin: app.kycGstin ?? app.gstin,
                pan: app.pan,
                cin: app.cin,
                stateCode: app.stateCode,
                address: app.address as object | null,
                contactName: app.contactName,
                phone: app.mobile,
                email: app.companyEmail,
                signatoryName: app.signatoryName,
                signatoryAadhaarLast4: app.signatoryAadhaarLast4,
                categoryIds: app.categoryIds,
                kycStatus: 'VERIFIED',
                kycVerifiedAt: app.kycEnteredAt,
                kycVerifiedBy: app.kycEnteredBy,
                sourceKey: key(ctx),
                applicationId: app.id,
              },
              actor(ctx),
            );
            // Licences need categories and a second person to verify them (licence centre, P4).
            if (certs.length > 0)
              await deps.tasksService.open(tx, {
                kind: 'LICENCE_ENTRY',
                vendorId,
                refId: app.id,
                dedupeKey: `LICENCE_ENTRY:${app.id}`,
                title: `Enter ${String(certs.length)} licence(s) / certification(s) from application ${app.appNo} in the licence centre`,
                payload: { applicationId: app.id, documents: certs.map((d) => ({ docId: d.id, type: d.type, number: d.number, validUntil: d.validUntil })) },
              });
            return { result: { vendorId, created } };
          });
        },
        async undo(ctx, result) {
          if (result.created !== true) return;
          await deps.runInTransaction((tx) => deps.profilesService.deactivateBySource(tx, String(result.vendorId), key(ctx), actor(ctx)));
        },
      },
      {
        name: 'ads_advertiser',
        async run(ctx) {
          const vendorId = vendorOf(ctx);
          const app = await appOf(ctx);
          const out = await deps.upstreams.call<{ advertiserId: string; created: boolean }>('ads', 'PUT', `/internal/ads/advertisers/by-vendor/${vendorId}`, {
            name: app.companyName.slice(0, 120),
            legalName: (app.legalName ?? app.companyName).slice(0, 160),
            gstin: app.kycGstin ?? app.gstin,
            stateCode: app.stateCode,
            billingAddress: app.address,
            actorUserId: ctx.actorUserId,
          });
          return { result: { vendorId, ...out } };
        },
        async undo(ctx, result) {
          if (result.created !== true) return;
          await deps.upstreams.call('ads', 'POST', `/internal/ads/advertisers/by-vendor/${String(result.vendorId)}/suspend`, { reason: 'vendor approval rolled back', actorUserId: ctx.actorUserId });
        },
      },
      {
        name: 'auth_invite',
        async run(ctx) {
          const app = await appOf(ctx);
          const out = await deps.upstreams.call<Record<string, unknown>>('auth', 'PUT', `/internal/access/vendor-invites/${key(ctx)}:${String(ctx.saga.runNo)}`, {
            vendorId: vendorOf(ctx),
            email: app.contactEmail,
            fullName: app.contactName,
            phone: app.mobile,
            roleKey: 'vendor_admin',
            actorUserId: ctx.actorUserId,
            reason: `vendor application ${app.appNo} approved`,
          });
          return { result: { vendorId: vendorOf(ctx), ...out } };
        },
        async undo(ctx) {
          await deps.upstreams.call('auth', 'POST', `/internal/access/vendor-invites/${key(ctx)}:${String(ctx.saga.runNo)}/revoke`, { actorUserId: ctx.actorUserId, reason: 'vendor approval rolled back' });
        },
      },
    ],
    async onDone(tx, saga, results) {
      if (!(await deps.applicationsRepository.lock(tx, saga.sourceId))) return;
      const app = await deps.applicationsRepository.find(saga.sourceId, tx);
      if (app?.status !== 'APPROVING') return;
      const vendorId = String(results.warehouse_vendor?.vendorId);
      await deps.applicationsRepository.update(tx, app.id, { status: 'APPROVED', vendorId });
      await deps.auditService.record(tx, { userId: saga.startedBy, ip: null, requestId: null }, { action: 'application.approved', targetType: 'application', targetId: app.id, after: { vendorId, sagaId: saga.id } });
    },
    async onRolledBack(tx, saga) {
      if (!(await deps.applicationsRepository.lock(tx, saga.sourceId))) return;
      const app = await deps.applicationsRepository.find(saga.sourceId, tx);
      if (app?.status !== 'APPROVING') return;
      await deps.applicationsRepository.update(tx, app.id, { status: 'IN_REVIEW', vendorId: null });
      await deps.auditService.record(tx, { userId: saga.startedBy, ip: null, requestId: null }, { action: 'application.approval_rolled_back', targetType: 'application', targetId: app.id, after: { sagaId: saga.id } });
    },
  };
};
