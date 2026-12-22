import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { approvalSlaDocs } from '@farmx/common/metrics';
import { AppError, ErrorCode } from '@farmx/common/errors';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import {
  farmerOf,
  farmerRead,
  farmerWrite,
  globalRead,
  globalWrite,
  rateLimit,
  staffOf,
  staffWrite,
  vetUserOf,
  vetUserRead,
  vetUserWrite,
} from '../../middleware/guards.js';
import { optionalIfMatchOf } from '../../middleware/http.js';
import { applicationsDocs as D } from './applications.docs.js';
import type {
  ApplicationSource,
  ApplicationStatus,
  ApproveInput,
  DocumentInput,
  DraftInput,
  InviteInput,
  InviteStatus,
  SubmitInput,
} from './applications.types.js';
import * as V from './applications.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('applicationsService');

interface Id {
  Params: { id: string };
}

/**
 * `/vet`: the FarmX Vet app's onboarding (`/onboarding/*`, VET accounts, D-81) and the farmer
 * app's D-63 routes (applying moved to the vet app: 410).
 */
export const applicationsAppRoutes: FastifyPluginAsync = async (app) => {
  app.post('/applications', { schema: routeDocs(D.apply), preHandler: farmerWrite }, async () => {
    throw new AppError(ErrorCode.NOT_FOUND, 'Apply in the FarmX Vet app', 410, {
      details: { reason: 'MOVED_TO_VET_APP' },
    });
  });
  app.get('/applications/me', { schema: routeDocs(D.mine), preHandler: farmerRead }, async (req) =>
    ok(await svc(req).mine(farmerOf(req))),
  );

  // ── FarmX Vet app ──
  app.get(
    '/onboarding/options',
    { schema: routeDocs(D.options), preHandler: vetUserRead },
    async (req) => ok(await svc(req).options()),
  );
  app.get(
    '/onboarding/application',
    { schema: routeDocs(D.current), preHandler: vetUserRead },
    async (req) => ok(await svc(req).current(vetUserOf(req))),
  );
  app.put<{ Body: DraftInput }>(
    '/onboarding/application',
    { schema: { ...V.draftSchema, ...routeDocs(D.saveDraft) }, preHandler: vetUserWrite },
    async (req) => ok(await svc(req).saveDraft(vetUserOf(req), optionalIfMatchOf(req), req.body)),
  );
  app.post<{ Body: DocumentInput }>(
    '/onboarding/application/documents',
    {
      schema: { ...V.documentSchema, ...routeDocs(D.addDocument) },
      preHandler: [...vetUserWrite, rateLimit('vet-apply-document', 40, 3600)],
    },
    async (req, reply) =>
      reply.code(201).send(ok(await svc(req).addDocument(vetUserOf(req), req.body))),
  );
  app.delete<{ Params: { documentId: string } }>(
    '/onboarding/application/documents/:documentId',
    { schema: { ...V.documentIdSchema, ...routeDocs(D.removeDocument) }, preHandler: vetUserWrite },
    async (req) => {
      await svc(req).removeDocument(vetUserOf(req), req.params.documentId);
      return ok({ documentId: req.params.documentId, removed: true });
    },
  );
  app.post<{ Body: SubmitInput }>(
    '/onboarding/application/submit',
    {
      schema: { ...V.submitSchema, ...routeDocs(D.submit) },
      preHandler: [...vetUserWrite, rateLimit('vet-apply', 5, 3600)],
    },
    async (req) => ok(await svc(req).submit(vetUserOf(req), req.body)),
  );
  app.post(
    '/onboarding/application/withdraw',
    { schema: routeDocs(D.withdraw), preHandler: vetUserWrite },
    async (req) => ok(await svc(req).withdraw(vetUserOf(req))),
  );
  app.get(
    '/onboarding/invite',
    { schema: routeDocs(D.myInvite), preHandler: vetUserRead },
    async (req) => ok(await svc(req).myInvite(vetUserOf(req))),
  );
  app.post<Id>(
    '/onboarding/invites/:id/accept',
    {
      schema: { ...V.inviteIdSchema, ...routeDocs(D.acceptInvite) },
      preHandler: [...vetUserWrite, rateLimit('vet-invite-accept', 10, 3600)],
    },
    async (req) => ok(await svc(req).acceptInvite(vetUserOf(req), req.params.id)),
  );
};

/** Admin `/admin/vet/applications` (GLOBAL grants) and `/admin/vet/invites`. */
export const applicationsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{
    Querystring: {
      status?: ApplicationStatus;
      source?: ApplicationSource;
      cursor?: string;
      limit: number;
    };
  }>(
    '/applications',
    {
      schema: { ...V.listApplicationsSchema, ...routeDocs(D.list) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => paginated(await svc(req).list(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/applications/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: D.list.tag,
            queue: 'vet applications',
            permission: 'vets.view',
            auth: D.list.auth,
            rule: 'Entry = an application is submitted (again); answer = approved, rejected or sent back for changes. Drafts never count. SLA one working day.',
          }),
        ),
      },
      preHandler: globalRead('vets.view'),
    },
    async (req) => ok(await svc(req).reviewSla(req.query)),
  );
  app.get<Id>(
    '/applications/:id',
    {
      schema: { ...V.applicationIdSchema, ...routeDocs(D.get) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => ok(await svc(req).get(req.params.id)),
  );
  app.post<Id>(
    '/applications/:id/claim',
    {
      schema: { ...V.applicationIdSchema, ...routeDocs(D.claim) },
      preHandler: globalWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).claim(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { note: string } }>(
    '/applications/:id/request-changes',
    {
      schema: { ...V.requestChangesSchema, ...routeDocs(D.requestChanges) },
      preHandler: globalWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).requestChanges(staffOf(req), req.params.id, req.body.note)),
  );
  app.post<Id & { Body: ApproveInput }>(
    '/applications/:id/approve',
    {
      schema: { ...V.approveSchema, ...routeDocs(D.approve) },
      preHandler: globalWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).approve(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/applications/:id/reject',
    {
      schema: { ...V.rejectSchema, ...routeDocs(D.reject) },
      preHandler: globalWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).reject(staffOf(req), req.params.id, req.body.reason)),
  );

  // ── invites ──
  app.get<{
    Querystring: { vetId?: string; status?: InviteStatus; cursor?: string; limit: number };
  }>(
    '/invites',
    {
      schema: { ...V.listInvitesSchema, ...routeDocs(D.listInvites) },
      preHandler: globalRead('vets.view'),
    },
    async (req) => paginated(await svc(req).listInvites(req.query)),
  );
  app.post<{ Body: InviteInput }>(
    '/invites',
    {
      schema: { ...V.inviteSchema, ...routeDocs(D.invite) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req, reply) => reply.code(201).send(ok(await svc(req).invite(staffOf(req), req.body))),
  );
  app.post<Id>(
    '/invites/:id/resend',
    {
      schema: { ...V.inviteIdSchema, ...routeDocs(D.resendInvite) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).resendInvite(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/invites/:id/revoke',
    {
      schema: { ...V.revokeInviteSchema, ...routeDocs(D.revokeInvite) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) => ok(await svc(req).revokeInvite(staffOf(req), req.params.id, req.body.reason)),
  );
};
