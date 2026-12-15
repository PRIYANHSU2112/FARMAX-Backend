import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { SagaRow } from './sagas.repository.js';

/** What a step sees: the saga, its input, and the results of the steps already done. */
export interface StepCtx {
  saga: SagaRow;
  input: Record<string, unknown>;
  results: Record<string, Record<string, unknown>>;
  /** Who started the saga (staff); every upstream call is attributed to them. */
  actorUserId: string;
}

export interface StepDef {
  name: string;
  /** Idempotent on the saga's keys. `skipped` = nothing to do (still records a result). */
  run(ctx: StepCtx): Promise<{ result: Record<string, unknown>; skipped?: boolean }>;
  /** Roll back: undoes only what this step created. Idempotent. */
  undo?(ctx: StepCtx, result: Record<string, unknown>): Promise<void>;
}

export interface SagaKind {
  steps: readonly StepDef[];
  onDone?(tx: Tx, saga: SagaRow, results: StepCtx['results']): Promise<void>;
  onRolledBack?(tx: Tx, saga: SagaRow): Promise<void>;
}

/** An advertiser row as ads `/internal/ads/advertisers` answers. */
export interface AdvertiserFacts {
  id: string;
  name: string;
  legalName: string;
  gstin: string | null;
  stateCode: string;
  billingAddress: object;
  licences: { type: string; number: string; expiresOn: string }[];
  kycVerifiedAt: string | null;
  vendorId: string | null;
  status: string;
}

type Deps = Pick<Cradle, 'upstreams' | 'profilesService' | 'tasksService' | 'runInTransaction'>;

export const advertiserOf = async (deps: Pick<Cradle, 'upstreams'>, id: string): Promise<AdvertiserFacts> => {
  const { items } = await deps.upstreams.page<AdvertiserFacts>('ads', `/internal/ads/advertisers?ids=${id}&limit=1`);
  const adv = items[0];
  if (adv === undefined) throw new Error(`Advertiser ${id} not found in ads-service`);
  return adv;
};

/**
 * ADVERTISER_LINK (sourceId = advertiserId; input { mode: CREATE | PICK, vendorId?, reason }):
 *  1 warehouse vendor: CREATE → by-source `adv:<id>` (create / reactivate); PICK → skipped
 *  2 profile: create / reactivate the profile; fill empty fields from the advertiser (merge rules)
 *  3 link the advertiser (409 when either side is already linked elsewhere)
 *  4 move the advertiser's VENDOR grants to the vendor id (no invite: the users exist)
 * Done → the profile snapshot is re-sent (the advertiser now applies it).
 */
export const advertiserLinkKind = (deps: Deps): SagaKind => {
  const key = (ctx: StepCtx) => `adv:${ctx.saga.sourceId}`;
  const vendorOf = (ctx: StepCtx) => String(ctx.results.warehouse_vendor?.vendorId ?? ctx.input.vendorId);
  return {
    steps: [
      {
        name: 'warehouse_vendor',
        async run(ctx) {
          if (ctx.input.mode === 'PICK') return { result: { vendorId: String(ctx.input.vendorId), created: false }, skipped: true };
          const adv = await advertiserOf(deps, ctx.saga.sourceId);
          const out = await deps.upstreams.call<{ vendorId: string; created: boolean }>('warehouse', 'PUT', `/internal/wms/vendors/by-source/${key(ctx)}`, {
            name: adv.name,
            gstin: adv.gstin,
            phone: null,
            email: null,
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
          const adv = await advertiserOf(deps, ctx.saga.sourceId);
          const wms = await deps.upstreams.call<{ id: string; code: string; name: string; gstin: string | null }>('warehouse', 'GET', `/internal/wms/vendors/${vendorId}`);
          const actor = { userId: ctx.actorUserId, ip: null, requestId: null };
          return deps.runInTransaction(async (tx) => {
            const { created } = await deps.profilesService.createOrReactivate(
              tx,
              { id: vendorId, code: wms.code, tradeName: wms.name, gstin: wms.gstin, sourceKey: key(ctx) },
              actor,
            );
            await deps.profilesService.mergeFromAdvertiser(tx, vendorId, adv, actor);
            if (adv.licences.length > 0)
              await deps.tasksService.open(tx, {
                kind: 'LICENCE_REENTRY',
                vendorId,
                refId: adv.id,
                dedupeKey: `LICENCE_REENTRY:${vendorId}:${adv.id}`,
                title: `Enter ${String(adv.licences.length)} advertiser licence(s) with their categories in the licence centre`,
                payload: { advertiserId: adv.id, licences: adv.licences },
              });
            return { result: { vendorId, created } };
          });
        },
        async undo(ctx, result) {
          if (result.created !== true) return;
          await deps.runInTransaction((tx) => deps.profilesService.deactivateBySource(tx, String(result.vendorId), key(ctx), { userId: ctx.actorUserId, ip: null, requestId: null }));
        },
      },
      {
        name: 'link_advertiser',
        async run(ctx) {
          const vendorId = vendorOf(ctx);
          await deps.upstreams.call('ads', 'POST', `/internal/ads/advertisers/${ctx.saga.sourceId}/link`, { vendorId, actorUserId: ctx.actorUserId });
          return { result: { vendorId } };
        },
        async undo(ctx, result) {
          await deps.upstreams.call('ads', 'POST', `/internal/ads/advertisers/${ctx.saga.sourceId}/unlink`, { vendorId: String(result.vendorId), actorUserId: ctx.actorUserId });
        },
      },
      {
        name: 'move_grants',
        async run(ctx) {
          const vendorId = vendorOf(ctx);
          const out = await deps.upstreams.call<{ moved: number; merged: number; movedIds: string[] }>('auth', 'POST', '/internal/access/vendor-grants/move', {
            key: key(ctx),
            fromScopeId: ctx.saga.sourceId,
            toScopeId: vendorId,
            actorUserId: ctx.actorUserId,
            reason: typeof ctx.input.reason === 'string' ? ctx.input.reason : 'advertiser linked to vendor',
          });
          return { result: { vendorId, ...out } };
        },
        async undo(ctx, result) {
          const ids = (result.movedIds as string[] | undefined) ?? [];
          if (ids.length === 0) return;
          // shortcut: duplicates revoked by the forward move stay revoked; the users keep that role at the vendor.
          await deps.upstreams.call('auth', 'POST', '/internal/access/vendor-grants/move', {
            key: `${key(ctx)}:undo`,
            fromScopeId: String(result.vendorId),
            toScopeId: ctx.saga.sourceId,
            actorUserId: ctx.actorUserId,
            reason: 'advertiser link rolled back',
            ids,
          });
        },
      },
    ],
    async onDone(tx, saga, results) {
      const picked = results.warehouse_vendor?.vendorId;
      await deps.profilesService.touch(tx, typeof picked === 'string' ? picked : String((saga.input as { vendorId?: string }).vendorId));
    },
  };
};

/** INVITE (sourceId = vendorId, one run per invite): "Invite Vendor Admin" for any vendor. */
export const inviteKind = (deps: Pick<Cradle, 'upstreams'>): SagaKind => {
  const key = (ctx: StepCtx) => `vendor:${ctx.saga.sourceId}:${String(ctx.saga.runNo)}`;
  return {
    steps: [
      {
        name: 'auth_invite',
        async run(ctx) {
          const out = await deps.upstreams.call<Record<string, unknown>>('auth', 'PUT', `/internal/access/vendor-invites/${key(ctx)}`, {
            vendorId: ctx.saga.sourceId,
            email: ctx.input.email,
            fullName: ctx.input.fullName,
            ...(ctx.input.phone === undefined || ctx.input.phone === null ? {} : { phone: ctx.input.phone }),
            roleKey: ctx.input.roleKey ?? 'vendor_admin',
            actorUserId: ctx.actorUserId,
            reason: ctx.input.reason,
          });
          return { result: out };
        },
        async undo(ctx) {
          await deps.upstreams.call('auth', 'POST', `/internal/access/vendor-invites/${key(ctx)}/revoke`, { actorUserId: ctx.actorUserId, reason: 'invite rolled back' });
        },
      },
    ],
  };
};
