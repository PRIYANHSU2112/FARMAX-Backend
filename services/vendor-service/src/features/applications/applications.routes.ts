import { ForbiddenError, NotFoundError } from '@farmx/common/errors';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';

import { admin, adminWrite, callerOf, publicLimit, vendor, vendorCallerOf } from '../../middleware/guards.js';
import { idParams } from '../../middleware/http.js';
import { pageOf } from '../../shared/helpers.js';
import { APPLICATION_ADMIN_DOCS as AD, APPLICATION_DOCS as D } from './applications.docs.js';
import type { QueueQuery } from './applications.repository.js';
import type { KycInput } from './applications.review.js';
import type { Applicant, DraftInput } from './applications.service.js';
import { readSession } from './applications.tokens.js';
import * as V from './applications.validation.js';

export const SESSION_HEADER = 'x-application-token';
const APPLICANTS = new WeakMap<FastifyRequest, string>();
const svc = (req: FastifyRequest) => req.diScope.resolve('applicationsService');
const review = (req: FastifyRequest) => req.diScope.resolve('applicationsReview');

/**
 * preHandler: a live applicant session for THIS application (`:id` must match). Renews the token in
 * the response header. A resume (or erasure) bumps sessionNo, which ends older sessions.
 */
const applicantSession: preHandlerAsyncHookHandler = async (req, reply) => {
  const raw = req.headers[SESSION_HEADER];
  const s = typeof raw === 'string' ? readSession(req.diScope.resolve('config').VENDOR_APPLICATION_SECRET, raw, Math.floor(Date.now() / 1000)) : null;
  const ended = () => new ForbiddenError('Your application session has ended; open your resume link again', { details: { reason: 'SESSION_ENDED' } });
  if (s === null) throw ended();
  const { id } = req.params as { id?: string };
  if (id !== undefined && id !== s.applicationId) throw new NotFoundError('Application');
  const row = await req.diScope.resolve('applicationsRepository').sessionOf(s.applicationId);
  if (row?.erasedAt !== null || row.sessionNo !== s.sessionNo) throw ended();
  APPLICANTS.set(req, s.applicationId);
  void reply.header(SESSION_HEADER, svc(req).session(s.applicationId, s.sessionNo));
};

const applicantOf = (req: FastifyRequest): Applicant => {
  const applicationId = APPLICANTS.get(req);
  if (applicationId === undefined) throw new Error('applicantOf: route is missing the applicant session');
  return { applicationId, ip: req.ip, requestId: req.id };
};

const read = [...publicLimit('application-read', 120, 60), applicantSession];
const write = [...publicLimit('application-write', 60, 60), applicantSession];

interface P { Params: { id: string } }
interface PD { Params: { id: string; docId: string } }

/** `/vendor-applications` (gateway `/v1/vendor-applications`): public onboarding #21–34. */
export const applicationsPublicRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: DraftInput }>(
    '/',
    { schema: { ...V.createSchema, ...routeDocs(D.create) }, preHandler: publicLimit('application-create', 30, 60) },
    async (req, reply) => {
      const out = await svc(req).create(req.body, req.ip, req.id);
      return reply.code(201).header(SESSION_HEADER, out.token).send(ok(out.view));
    },
  );
  app.get<{ Querystring: { gstin: string } }>(
    '/check-gstin',
    { schema: { ...V.checkGstinSchema, ...routeDocs(D.checkGstin) }, preHandler: publicLimit('application-gstin', 20, 60) },
    async (req) => ok(await svc(req).checkGstin(req.query.gstin)),
  );
  app.post<{ Body: { mobile?: string; email?: string } }>(
    '/resume-link/request',
    { schema: { ...V.resumeRequestSchema, ...routeDocs(D.resumeRequest) }, preHandler: publicLimit('application-link', 5, 600) },
    async (req) => ok(svc(req).requestLink(req.body)),
  );
  app.post<{ Body: { token: string } }>(
    '/resume/start',
    { schema: { ...V.resumeStartSchema, ...routeDocs(D.resumeStart) }, preHandler: publicLimit('application-resume', 10, 600) },
    async (req) => ok(await svc(req).resumeStart(req.body.token)),
  );
  app.post<{ Body: { token: string; otp: string } }>(
    '/resume/verify',
    { schema: { ...V.resumeVerifySchema, ...routeDocs(D.resumeVerify) }, preHandler: publicLimit('application-resume', 10, 600) },
    async (req, reply) => {
      const out = await svc(req).resumeVerify(req.body.token, req.body.otp, req.ip, req.id);
      return reply.header(SESSION_HEADER, out.token).send(ok(out.view));
    },
  );
  app.get('/track', { schema: routeDocs(D.track), preHandler: read }, async (req) => ok(await svc(req).track(applicantOf(req))));

  app.get<P>('/:id', { schema: { ...idParams, ...routeDocs(D.get) }, preHandler: read }, async (req) => ok(await svc(req).get(applicantOf(req))));
  app.patch<P & { Body: DraftInput & { expectedVersion?: number } }>('/:id', { schema: { ...V.updateSchema, ...routeDocs(D.update) }, preHandler: write }, async (req) =>
    ok(await svc(req).update(applicantOf(req), req.body)),
  );
  app.post<P>('/:id/resume-link', { schema: { ...idParams, ...routeDocs(D.resumeLink) }, preHandler: write }, async (req) => ok(await svc(req).resumeLink(applicantOf(req))));
  app.post<P & { Body: { signatoryName: string; aadhaarLast4: string } }>(
    '/:id/aadhaar/otp',
    { schema: { ...V.otpSendSchema, ...routeDocs(D.otpSend) }, preHandler: write },
    async (req) => ok(await svc(req).otpSend(applicantOf(req), req.body)),
  );
  app.post<P & { Body: { otp: string } }>('/:id/aadhaar/verify', { schema: { ...V.otpVerifySchema, ...routeDocs(D.otpVerify) }, preHandler: write }, async (req) =>
    ok(await svc(req).otpVerify(applicantOf(req), req.body.otp)),
  );
  app.post<P>('/:id/upload-ticket', { schema: { ...idParams, ...routeDocs(D.uploadTicket) }, preHandler: write }, async (req) => ok(await svc(req).ticket(applicantOf(req))));
  app.post<P & { Body: { type: string; receipt: string } }>(
    '/:id/documents',
    { schema: { ...V.documentSchema, ...routeDocs(D.addDocument) }, preHandler: write },
    async (req, reply) => reply.code(201).send(ok(await svc(req).addDocument(applicantOf(req), req.body))),
  );
  app.delete<PD>('/:id/documents/:docId', { schema: { ...V.docParams, ...routeDocs(D.removeDocument) }, preHandler: write }, async (req, reply) => {
    await svc(req).removeDocument(applicantOf(req), req.params.docId);
    return reply.code(204).send();
  });
  app.post<PD & { Body: { receipt: string } }>(
    '/:id/documents/:docId/reupload',
    { schema: { ...V.reuploadSchema, ...routeDocs(D.reupload) }, preHandler: write },
    async (req, reply) => reply.code(201).send(ok(await svc(req).reupload(applicantOf(req), req.params.docId, req.body.receipt))),
  );
  app.post<P & { Body: { type: string; number?: string; label?: string; validUntil?: string; receipt: string } }>(
    '/:id/certifications',
    { schema: { ...V.certificationSchema, ...routeDocs(D.addCertification) }, preHandler: write },
    async (req, reply) => reply.code(201).send(ok(await svc(req).addCertification(applicantOf(req), req.body))),
  );
  app.post<P & { Body: { consent: true; expectedVersion?: number } }>('/:id/submit', { schema: { ...V.submitSchema, ...routeDocs(D.submit) }, preHandler: write }, async (req) =>
    ok(await svc(req).submit(applicantOf(req), req.body)),
  );
  app.post<P>('/:id/reapply', { schema: { ...idParams, ...routeDocs(D.reapply) }, preHandler: write }, async (req, reply) => {
    const out = await svc(req).reapply(applicantOf(req));
    return reply.code(201).header(SESSION_HEADER, out.token).send(ok(out.view));
  });
};

/** `/vendor/onboarding` (#35, vendor portal). */
export const applicationsVendorRoutes: FastifyPluginAsync = async (app) => {
  app.post<{ Body: { documentKey: string; documentVersion: string } }>(
    '/acknowledge',
    { schema: { ...V.acknowledgeSchema, ...routeDocs(D.acknowledge) }, preHandler: vendor('vendor_portal.view') },
    async (req) => {
      const vc = vendorCallerOf(req);
      return ok(await svc(req).acknowledge({ vendorId: vc.vendorId, userId: vc.userId, ip: vc.ip }, req.body));
    },
  );
  app.get('/acknowledgements', { schema: routeDocs(D.acknowledgements), preHandler: vendor('vendor_portal.view') }, async (req) => {
    const vc = vendorCallerOf(req);
    return ok(await svc(req).acknowledgements(vc.vendorId, vc.userId));
  });
};

const sendFile = (reply: FastifyReply, f: { fileName: string; mime: string; body: Buffer }) =>
  reply
    .header('content-type', f.mime)
    .header('content-disposition', `attachment; filename="${f.fileName.replaceAll('"', '')}"`)
    .header('cache-control', 'private, no-store')
    .send(f.body);

type VR = P & { Body: { expectedVersion: number; reason: string } };

/** `/admin/vendors/applications` (gateway `/v1/admin/vendors/applications`). */
export const applicationsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: QueueQuery }>('/', { schema: { ...V.queueSchema, ...routeDocs(AD.queue) }, preHandler: admin('vendors.view') }, async (req) =>
    paginated(pageOf(await review(req).queue(req.query), req.query.limit)),
  );
  app.get<P>('/:id', { schema: { ...idParams, ...routeDocs(AD.detail) }, preHandler: admin('vendors.view') }, async (req) => ok(await review(req).detail(callerOf(req), req.params.id)));
  app.get<PD>('/:id/documents/:docId/file', { schema: { ...V.docParams, ...routeDocs(AD.file) }, preHandler: admin('vendors.kyc_view') }, async (req, reply) =>
    sendFile(reply, await review(req).file(callerOf(req), req.params.id, req.params.docId)),
  );
  app.post<VR>('/:id/start-review', { schema: { ...V.versionReasonSchema, ...routeDocs(AD.startReview) }, preHandler: adminWrite('vendors.kyc_review') }, async (req) =>
    ok(await review(req).startReview(callerOf(req), req.params.id, req.body)),
  );
  app.put<P & { Body: KycInput }>('/:id/kyc', { schema: { ...V.kycSchema, ...routeDocs(AD.kyc) }, preHandler: adminWrite('vendors.kyc_review') }, async (req) =>
    ok(await review(req).enterKyc(callerOf(req), req.params.id, req.body)),
  );
  app.post<VR>('/:id/confirm-identity', { schema: { ...V.versionReasonSchema, ...routeDocs(AD.confirmIdentity) }, preHandler: adminWrite('vendors.kyc_review') }, async (req) =>
    ok(await review(req).confirmIdentity(callerOf(req), req.params.id, req.body)),
  );
  app.post<PD & { Body: { decision: 'ACCEPT' | 'RETURN'; problem?: string | null; reason: string } }>(
    '/:id/documents/:docId/review',
    { schema: { ...V.reviewDocumentSchema, ...routeDocs(AD.reviewDocument) }, preHandler: adminWrite('vendors.kyc_review') },
    async (req) => ok(await review(req).reviewDocument(callerOf(req), req.params.id, req.params.docId, req.body)),
  );
  app.post<P & { Body: { check: string; source: string; result: string; checkedAt: string; note?: string | null } }>(
    '/:id/registry-checks',
    { schema: { ...V.registryCheckSchema, ...routeDocs(AD.registryCheck) }, preHandler: adminWrite('vendors.kyc_review') },
    async (req) => ok(await review(req).addRegistryCheck(callerOf(req), req.params.id, req.body)),
  );
  app.post<{ Params: { id: string; checkId: string }; Body: { reason: string } }>(
    '/:id/registry-checks/:checkId/sign-off',
    { schema: { ...V.signOffSchema, ...routeDocs(AD.signOff) }, preHandler: adminWrite('vendors.approve') },
    async (req) => ok(await review(req).signOffRegistryCheck(callerOf(req), req.params.id, req.params.checkId, req.body.reason)),
  );
  app.post<P & { Body: { expectedVersion: number; note: string } }>(
    '/:id/return',
    { schema: { ...V.returnSchema, ...routeDocs(AD.return) }, preHandler: adminWrite('vendors.approve') },
    async (req) => ok(await review(req).returnToApplicant(callerOf(req), req.params.id, req.body)),
  );
  app.post<VR>('/:id/reject', { schema: { ...V.versionReasonSchema, ...routeDocs(AD.reject) }, preHandler: adminWrite('vendors.approve') }, async (req) =>
    ok(await review(req).reject(callerOf(req), req.params.id, req.body)),
  );
  app.post<VR>('/:id/approve', { schema: { ...V.versionReasonSchema, ...routeDocs(AD.approve) }, preHandler: adminWrite('vendors.approve') }, async (req) =>
    ok(await review(req).approve(callerOf(req), req.params.id, req.body)),
  );
  app.post<P & { Body: { expectedVersion: number; requestRef: string; reason: string } }>(
    '/:id/erasure-request',
    { schema: { ...V.erasureRequestSchema, ...routeDocs(AD.requestErasure) }, preHandler: adminWrite('vendors.kyc_review') },
    async (req) => ok(await review(req).requestErasure(callerOf(req), req.params.id, req.body)),
  );
  app.post<VR>('/:id/erase', { schema: { ...V.versionReasonSchema, ...routeDocs(AD.erase) }, preHandler: adminWrite('vendors.kyc_delete') }, async (req) =>
    ok(await review(req).erase(callerOf(req), req.params.id, req.body)),
  );
};
