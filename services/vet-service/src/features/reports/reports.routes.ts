import { ok } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';

import { type StatsRange, statsQuery } from '@farmx/common/stats';

import { doctorRead, globalRead, staffOf, staffRead } from '../../middleware/guards.js';

import { reportsDocs as D } from './reports.docs.js';
import * as V from './reports.validation.js';

const svc = (req: FastifyRequest) => req.diScope.resolve('reportsService');

/** Doctor `/vet/doctor`: my stats. */
export const reportsDoctorRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: { from?: string; to?: string } }>(
    '/me/stats',
    { schema: { ...V.myStatsSchema, ...routeDocs(D.myStats) }, preHandler: doctorRead },
    async (req) => ok(await svc(req).myStats(staffOf(req), req.query)),
  );
};

/** Admin `/admin/vet/reports`. */
export const reportsAdminRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Querystring: StatsRange }>(
    '/metrics',
    {
      schema: { querystring: statsQuery(), ...routeDocs(D.metrics) },
      preHandler: globalRead('prescriptions.view'),
    },
    async (req) => ok(await svc(req).metrics(req.query)),
  );
  app.get<{ Querystring: { from: string; to: string } }>(
    '/reports/vet-performance',
    {
      schema: { ...V.periodSchema, ...routeDocs(D.vetPerformance) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).vetPerformance(staffOf(req), req.query)),
  );
  app.get<{ Querystring: { vetId: string; from: string; to: string } }>(
    '/reports/fee-statement',
    {
      schema: { ...V.feeStatementSchema, ...routeDocs(D.feeStatement) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).feeStatement(staffOf(req), req.query)),
  );
  app.get<{ Querystring: { from: string; to: string } }>(
    '/reports/antimicrobial-use',
    {
      schema: { ...V.periodSchema, ...routeDocs(D.antimicrobialUse) },
      preHandler: staffRead('vets.view'),
    },
    async (req) => ok(await svc(req).antimicrobialUse(staffOf(req), req.query)),
  );
};
