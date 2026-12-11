import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { SettlementDeductions } from './settlement.deductions.js';
import { SettlementMetrics } from './settlement.metrics.js';
import { SettlementPayables } from './settlement.payables.js';
import { SettlementPayees } from './settlement.payees.js';
import { SettlementRepository } from './settlement.repository.js';
import { settlementInternalRoutes, settlementRoutes } from './settlement.routes.js';
import { SettlementRuns } from './settlement.runs.js';
import { SettlementStatements } from './settlement.statements.js';
import { SettlementTerms } from './settlement.terms.js';

declare module '@fastify/awilix' {
  interface Cradle {
    settlementRepository: SettlementRepository;
    settlementTerms: SettlementTerms;
    settlementPayables: SettlementPayables;
    settlementDeductions: SettlementDeductions;
    settlementRuns: SettlementRuns;
    settlementStatements: SettlementStatements;
    settlementPayees: SettlementPayees;
    settlementMetrics: SettlementMetrics;
  }
}

/** D-77 W19.04/.05/.07/.08: terms, payables, deductions, runs, reversals, statements, payees, KPIs. */
export const settlementModule = defineModule({
  name: 'settlement',
  prefix: '/admin/settlements',
  register: (container) => {
    container.register({
      settlementRepository: asClass(SettlementRepository).singleton(),
      settlementTerms: asClass(SettlementTerms).singleton(),
      settlementPayables: asClass(SettlementPayables).singleton(),
      settlementDeductions: asClass(SettlementDeductions).singleton(),
      settlementRuns: asClass(SettlementRuns).singleton(),
      settlementStatements: asClass(SettlementStatements).singleton(),
      settlementPayees: asClass(SettlementPayees).singleton(),
      settlementMetrics: asClass(SettlementMetrics).singleton(),
    });
  },
  routes: settlementRoutes,
});

/** `/internal/settlements/*` for warehouse-service (service token). */
export const settlementInternalModule = defineModule({
  name: 'settlement-internal',
  prefix: '/internal/settlements',
  routes: settlementInternalRoutes,
});
