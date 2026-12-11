import { approvalSlaDocs } from '@farmx/common/metrics';
import { type StatsRange, statsQuery } from '@farmx/common/stats';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import {
  doctorRead,
  doctorWrite,
  farmerOf,
  farmerRead,
  farmerWrite,
  globalWrite,
  rateLimit,
  staffOf,
  staffRead,
  staffWrite,
} from '../../middleware/guards.js';
import { ifMatchOf } from '../../middleware/http.js';
import { prescriptionsDocs as D } from './prescriptions.docs.js';
import type {
  AdminRxQuery,
  DraftInput,
  FarmerListQuery,
  OutcomeInput,
  OutsideInput,
  RxStatus,
  TemplateInput,
  WarningAck,
} from './prescriptions.types.js';
import * as V from './prescriptions.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('prescriptionsService');
const views = (req: FastifyRequest) => req.diScope.resolve('prescriptionsViews');

interface Id {
  Params: { id: string };
}
interface Page {
  cursor?: string;
  limit: number;
}

const sendPdf = (reply: FastifyReply, out: { pdf: Buffer; etag: string; fileName: string }) =>
  reply
    .header('content-type', 'application/pdf')
    .header('content-disposition', `inline; filename="${out.fileName}"`)
    .header('etag', out.etag)
    .header('cache-control', 'private, max-age=300')
    .send(out.pdf);

/** Farmer `/vet`: prescriptions (screens 10, 11, 15, 16, 17), outside Rx, public verify. */
export const prescriptionsRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: FarmerListQuery }>(
    '/prescriptions',
    { schema: { ...V.farmerListSchema, ...routeDocs(D.list) }, preHandler: farmerRead },
    async (req) => {
      const farmer = farmerOf(req);
      const ps = req.diScope.resolve('prescriptionsService');
      return paginated(
        await views(req).list(farmer, req.query, (rxIds, itemIds) =>
          ps.listProgress(rxIds, itemIds),
        ),
      );
    },
  );
  app.get<Id>(
    '/prescriptions/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.detail) }, preHandler: farmerRead },
    async (req) => ok(await views(req).detail(farmerOf(req), req.params.id)),
  );
  app.get<Id>(
    '/prescriptions/:id/document',
    { schema: { ...V.idSchema, ...routeDocs(D.document) }, preHandler: farmerRead },
    async (req) => ok(await views(req).document(farmerOf(req), req.params.id)),
  );
  app.get<Id>(
    '/prescriptions/:id/pdf',
    { schema: { ...V.idSchema, ...routeDocs(D.pdf) }, preHandler: farmerRead },
    async (req, reply) => sendPdf(reply, await views(req).pdf(farmerOf(req), req.params.id)),
  );
  app.post<Id>(
    '/prescriptions/:id/share',
    {
      schema: { ...V.idSchema, ...routeDocs(D.share) },
      preHandler: [...farmerWrite, rateLimit('rx-share', 20, 3600)],
    },
    async (req) => ok(await views(req).share(farmerOf(req), req.params.id)),
  );
  app.get<Id>(
    '/prescriptions/:id/medical-record',
    { schema: { ...V.idSchema, ...routeDocs(D.medicalRecord) }, preHandler: farmerRead },
    async (req) => ok(await views(req).medicalRecord(farmerOf(req), req.params.id)),
  );
  app.post<Id>(
    '/prescriptions/:id/review-request',
    { schema: { ...V.idSchema, ...routeDocs(D.reviewRequest) }, preHandler: farmerWrite },
    async (req) => ok(await views(req).reviewRequest(farmerOf(req), req.params.id)),
  );
  app.post<{ Body: OutsideInput }>(
    '/outside-prescriptions',
    {
      schema: { ...V.outsideUploadSchema, ...routeDocs(D.outsideUpload) },
      preHandler: [...farmerWrite, rateLimit('outside-rx', 10, 3600)],
    },
    async (req, reply) => {
      reply.code(201);
      return ok(await svc(req).uploadOutside(farmerOf(req), req.body));
    },
  );
  app.get<{ Querystring: Page & { farmId: string } }>(
    '/outside-prescriptions',
    {
      schema: { ...V.outsideFarmerListSchema, ...routeDocs(D.outsideList) },
      preHandler: farmerRead,
    },
    async (req) =>
      paginated(
        await svc(req).listOutsideForFarmer(
          farmerOf(req),
          req.query.farmId,
          req.query.cursor,
          req.query.limit,
        ),
      ),
  );
  app.get<{ Params: { token: string } }>(
    '/public/rx/:token',
    {
      schema: { ...V.tokenSchema, ...routeDocs(D.publicVerify) },
      preHandler: [rateLimit('rx-verify', 60, 60)],
    },
    async (req) => ok(await views(req).verifyPublic(req.params.token)),
  );
};

/** Doctor `/vet/doctor`: templates, quote, drafts, issue, supersede, cancel, outcome, outside Rx. */
export const prescriptionsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/rx-templates',
    { schema: routeDocs(D.templates), preHandler: doctorRead },
    async (req) => ok(await svc(req).templates(true)),
  );
  app.post<{ Body: DraftInput }>(
    '/prescriptions/quote',
    { schema: { ...V.draftSchema, ...routeDocs(D.quote) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).quote(staffOf(req), req.body)),
  );
  app.post<{ Body: DraftInput }>(
    '/prescriptions',
    { schema: { ...V.draftSchema, ...routeDocs(D.create) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).createDraft(staffOf(req), req.body)),
  );
  app.get<{ Querystring: Page & { status?: RxStatus } }>(
    '/prescriptions',
    { schema: { ...V.vetListSchema, ...routeDocs(D.vetList) }, preHandler: doctorRead },
    async (req) => paginated(await views(req).vetList(staffOf(req), req.query)),
  );
  app.get<Id>(
    '/prescriptions/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.vetGet) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).getForVet(staffOf(req), req.params.id)),
  );
  app.put<Id & { Body: DraftInput }>(
    '/prescriptions/:id',
    { schema: { ...V.updateDraftSchema, ...routeDocs(D.update) }, preHandler: doctorWrite },
    async (req) =>
      ok(await svc(req).updateDraft(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.post<Id & { Body: { acknowledgements: WarningAck[] } }>(
    '/prescriptions/:id/issue',
    { schema: { ...V.issueSchema, ...routeDocs(D.issue) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).issue(staffOf(req), req.params.id, req.body.acknowledgements)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/prescriptions/:id/supersede',
    { schema: { ...V.reasonSchema, ...routeDocs(D.supersede) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).supersede(staffOf(req), req.params.id, req.body.reason)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/prescriptions/:id/cancel',
    { schema: { ...V.reasonSchema, ...routeDocs(D.vetCancel) }, preHandler: doctorWrite },
    async (req) =>
      ok(
        await svc(req).cancel({ staff: staffOf(req), asVet: true }, req.params.id, req.body.reason),
      ),
  );
  app.put<Id & { Body: OutcomeInput }>(
    '/prescriptions/:id/outcome',
    { schema: { ...V.outcomeSchema, ...routeDocs(D.outcome) }, preHandler: doctorWrite },
    async (req) =>
      ok(await svc(req).putOutcome(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.get<{ Querystring: Page & { status?: 'UNDER_REVIEW' | 'COUNTERSIGNED' | 'REJECTED' } }>(
    '/outside-prescriptions',
    {
      schema: { ...V.outsideVetListSchema, ...routeDocs(D.vetOutsideList) },
      preHandler: doctorRead,
    },
    async (req) =>
      paginated(
        await svc(req).listOutsideForVet(
          staffOf(req),
          req.query.status,
          req.query.cursor,
          req.query.limit,
        ),
      ),
  );
  app.get<Id>(
    '/outside-prescriptions/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.vetOutsideGet) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).outsideForVet(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: Omit<DraftInput, 'farmId'> & { acknowledgements: WarningAck[] } }>(
    '/outside-prescriptions/:id/countersign',
    { schema: { ...V.countersignSchema, ...routeDocs(D.countersign) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).countersign(staffOf(req), req.params.id, req.body)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/outside-prescriptions/:id/reject',
    { schema: { ...V.reasonSchema, ...routeDocs(D.reject) }, preHandler: doctorWrite },
    async (req) => ok(await svc(req).rejectOutside(staffOf(req), req.params.id, req.body.reason)),
  );
};

/** Admin `/admin/vet`: prescriptions, export, warnings, templates, outside Rx. */
export const prescriptionsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: AdminRxQuery }>(
    '/prescriptions',
    {
      schema: { ...V.adminListSchema, ...routeDocs(D.adminList) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => paginated(await views(req).adminList(staffOf(req), req.query)),
  );
  app.get<{ Querystring: AdminRxQuery }>(
    '/prescriptions/export',
    {
      schema: { ...V.adminListSchema, ...routeDocs(D.export) },
      preHandler: [...staffRead('vets.view'), rateLimit('rx-export', 10, 3600)],
    },
    async (req, reply) =>
      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="prescriptions.csv"')
        .send(await views(req).exportCsv(staffOf(req), req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/prescriptions/stats',
    {
      schema: { ...V.statsSchema, ...routeDocs(D.adminStats) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await views(req).stats(staffOf(req), req.query)),
  );
  app.get<Id>(
    '/prescriptions/:id',
    { schema: { ...V.idSchema, ...routeDocs(D.adminGet) }, preHandler: staffRead('vets.view') },
    async (req) => ok(await views(req).adminGet(staffOf(req), req.params.id)),
  );
  app.post<Id & { Body: { reason: string } }>(
    '/prescriptions/:id/cancel',
    {
      schema: { ...V.reasonSchema, ...routeDocs(D.adminCancel) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) =>
      ok(
        await svc(req).cancel(
          { staff: staffOf(req), asVet: false },
          req.params.id,
          req.body.reason,
        ),
      ),
  );
  app.get<{ Querystring: Page & { type?: 'DUPLICATE_THERAPY' | 'INTERACTION' | 'OFF_LABEL' } }>(
    '/warnings',
    {
      schema: { ...V.warningsSchema, ...routeDocs(D.warnings) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => paginated(await svc(req).warnings(req.query)),
  );
  app.get(
    '/rx-templates',
    { schema: routeDocs(D.templatesAdmin), preHandler: staffRead('vets.view') },
    async (req) => ok(await svc(req).templates(false)),
  );
  app.post<{ Body: TemplateInput }>(
    '/rx-templates',
    {
      schema: { ...V.createTemplateSchema, ...routeDocs(D.createTemplate) },
      preHandler: globalWrite('vets.configure'),
    },
    async (req, reply) => {
      reply.code(201);
      return ok(await svc(req).createTemplate(staffOf(req), req.body));
    },
  );
  app.patch<Id & { Body: Partial<TemplateInput> & { active?: boolean } }>(
    '/rx-templates/:id',
    {
      schema: { ...V.updateTemplateSchema, ...routeDocs(D.updateTemplate) },
      preHandler: globalWrite('vets.configure'),
    },
    async (req) =>
      ok(await svc(req).updateTemplate(staffOf(req), req.params.id, ifMatchOf(req), req.body)),
  );
  app.post<Id>(
    '/rx-templates/:id/deactivate',
    {
      schema: { ...V.idSchema, ...routeDocs(D.deactivateTemplate) },
      preHandler: globalWrite('vets.configure'),
    },
    async (req) =>
      ok(
        await svc(req).updateTemplate(staffOf(req), req.params.id, ifMatchOf(req), {
          active: false,
        }),
      ),
  );
  app.get<{
    Querystring: Page & {
      status?: 'UPLOADED' | 'UNDER_REVIEW' | 'COUNTERSIGNED' | 'REJECTED';
      reviewerVetId?: string;
    };
  }>(
    '/outside-prescriptions',
    {
      schema: { ...V.outsideStaffListSchema, ...routeDocs(D.outsideAdminList) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => paginated(await svc(req).listOutsideForStaff(req.query)),
  );
  app.get<{ Querystring: StatsRange }>(
    '/outside-prescriptions/sla',
    {
      schema: {
        querystring: statsQuery(),
        ...routeDocs(
          approvalSlaDocs({
            tag: D.outsideAdminList.tag,
            queue: 'outside prescriptions',
            permission: 'vets.view',
            auth: D.outsideAdminList.auth,
            rule: 'Entry = a farmer uploads a prescription from outside; decision = countersigned or rejected by a vet. SLA one working day.',
          }),
        ),
      },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).outsideSla(req.query)),
  );
  app.post<Id & { Body: { reviewerVetId: string } }>(
    '/outside-prescriptions/:id/assign',
    {
      schema: { ...V.assignSchema, ...routeDocs(D.assign) },
      preHandler: staffWrite('vets.manage'),
    },
    async (req) =>
      ok(await svc(req).assignOutside(staffOf(req), req.params.id, req.body.reviewerVetId)),
  );
};
