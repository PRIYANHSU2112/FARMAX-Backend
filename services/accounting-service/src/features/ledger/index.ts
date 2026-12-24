import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { LedgerPosting } from './ledger.posting.js';
import { LedgerRepository } from './ledger.repository.js';
import { ledgerRoutes } from './ledger.routes.js';
import { LedgerService } from './ledger.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    ledgerRepository: LedgerRepository;
    ledgerService: LedgerService;
    ledgerPosting: LedgerPosting;
  }
}

export type { Fact, Leg, PartyType } from './ledger.posting.js';
export { type Entry, type EntryLine, SHOWN_LINES } from './ledger.service.js';

/** Journals and the general ledger. */
export const ledgerModule = defineModule({
  name: 'ledger',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      ledgerRepository: asClass(LedgerRepository).singleton(),
      ledgerService: asClass(LedgerService).singleton(),
      ledgerPosting: asClass(LedgerPosting).singleton(),
    });
  },
  routes: ledgerRoutes,
});
