// Public API of the referrals feature (D-71 Refer & Earn). Other features import ONLY from here.
import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { createReferralEventHandlers } from './referrals.events.js';
import { ReferralsRepository } from './referrals.repository.js';
import { referralsAdminRoutes, referralsRoutes } from './referrals.routes.js';
import { ReferralsService } from './referrals.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    referralsRepository: ReferralsRepository;
    referralsService: ReferralsService;
    referralEventHandlers: EventHandlerMap;
  }
}

export const referralsModule = defineModule({
  name: 'referrals',
  prefix: '/referrals',
  register: (container) => {
    container.register({
      referralsRepository: asClass(ReferralsRepository).singleton(),
      referralsService: asClass(ReferralsService).singleton(),
      referralEventHandlers: asFunction(createReferralEventHandlers).singleton(),
    });
  },
  routes: referralsRoutes,
});

export const referralsAdminModule = defineModule({
  name: 'referrals-admin',
  prefix: '/admin/referrals',
  routes: referralsAdminRoutes,
});

export { ADMIN_REFERRALS_TAG, REFERRALS_TAG } from './referrals.docs.js';
export type { ReferralsService } from './referrals.service.js';
