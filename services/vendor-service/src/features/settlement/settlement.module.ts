import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { SettlementBills } from './settlement.bills.js';
import { SettlementBillsRepository } from './settlement.bills.repository.js';
import { SettlementDeductions } from './settlement.deductions.js';
import { SettlementInvoices } from './settlement.invoices.js';
import { SettlementMetrics } from './settlement.metrics.js';
import { SettlementPayables } from './settlement.payables.js';
import { SettlementPayees } from './settlement.payees.js';
import { SettlementRepository } from './settlement.repository.js';
import { SettlementReturns } from './settlement.returns.js';
import { settlementInternalRoutes, settlementInvoiceRoutes, settlementRoutes, settlementVendorRoutes } from './settlement.routes.js';
import { SettlementRuns } from './settlement.runs.js';
import { SettlementSales } from './settlement.sales.js';
import { SettlementSalesRepository } from './settlement.sales.repository.js';
import { SettlementStatements } from './settlement.statements.js';
import { SettlementTerms } from './settlement.terms.js';
import { SettlementVendor } from './settlement.vendor.js';

declare module '@fastify/awilix' {
  interface Cradle {
    settlementRepository: SettlementRepository;
    settlementBillsRepository: SettlementBillsRepository;
    settlementBills: SettlementBills;
    settlementReturns: SettlementReturns;
    settlementTerms: SettlementTerms;
    settlementPayables: SettlementPayables;
    settlementDeductions: SettlementDeductions;
    settlementRuns: SettlementRuns;
    settlementStatements: SettlementStatements;
    settlementPayees: SettlementPayees;
    settlementMetrics: SettlementMetrics;
    settlementVendor: SettlementVendor;
    settlementInvoices: SettlementInvoices;
    settlementSalesRepository: SettlementSalesRepository;
    settlementSales: SettlementSales;
  }
}

/** D-77 W19.04/.05/.07/.08: terms, payables, deductions, runs, reversals, statements, payees, KPIs. */
export const settlementModule = defineModule({
  name: 'settlement',
  prefix: '/admin/settlements',
  register: (container) => {
    container.register({
      settlementRepository: asClass(SettlementRepository).singleton(),
      settlementBillsRepository: asClass(SettlementBillsRepository).singleton(),
      settlementBills: asClass(SettlementBills).singleton(),
      settlementReturns: asClass(SettlementReturns).singleton(),
      settlementTerms: asClass(SettlementTerms).singleton(),
      settlementPayables: asClass(SettlementPayables).singleton(),
      settlementDeductions: asClass(SettlementDeductions).singleton(),
      settlementRuns: asClass(SettlementRuns).singleton(),
      settlementStatements: asClass(SettlementStatements).singleton(),
      settlementPayees: asClass(SettlementPayees).singleton(),
      settlementMetrics: asClass(SettlementMetrics).singleton(),
      settlementVendor: asClass(SettlementVendor).singleton(),
      settlementInvoices: asClass(SettlementInvoices).singleton(),
      settlementSalesRepository: asClass(SettlementSalesRepository).singleton(),
      settlementSales: asClass(SettlementSales).singleton(),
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

/** D-79 vendor portal settlements (#79–#86), own vendor only. */
export const settlementVendorModule = defineModule({ name: 'settlement-vendor', prefix: '/vendor/settlements', routes: settlementVendorRoutes });

/** Staff: vendor tax invoices and the ones that do not match their daily bills. */
export const settlementInvoiceModule = defineModule({ name: 'settlement-invoices', prefix: '/admin/settlements/invoices', routes: settlementInvoiceRoutes });
