// Public API of the membership feature (D-71 tiers). Other features import ONLY from here.
import { defineModule } from '@farmx/common/server';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';
import { MembershipBenefitsService } from './membership.benefits.js';
import { createMembershipEventHandlers } from './membership.events.js';
import { MembershipProgramsService } from './membership.programs.js';
import { MembershipRepository } from './membership.repository.js';
import {
  membershipAdminRoutes,
  membershipInternalRoutes,
  membershipRoutes,
} from './membership.routes.js';
import { MembershipService } from './membership.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    membershipRepository: MembershipRepository;
    membershipProgramsService: MembershipProgramsService;
    membershipBenefitsService: MembershipBenefitsService;
    membershipService: MembershipService;
    membershipEventHandlers: EventHandlerMap;
  }
}

export const membershipModule = defineModule({
  name: 'membership',
  prefix: '/membership',
  register: (container) => {
    container.register({
      membershipRepository: asClass(MembershipRepository).singleton(),
      membershipProgramsService: asClass(MembershipProgramsService).singleton(),
      membershipBenefitsService: asClass(MembershipBenefitsService).singleton(),
      membershipService: asClass(MembershipService).singleton(),
      membershipEventHandlers: asFunction(createMembershipEventHandlers).singleton(),
    });
  },
  routes: membershipRoutes,
});

export const membershipAdminModule = defineModule({
  name: 'membership-admin',
  prefix: '/admin/membership',
  routes: membershipAdminRoutes,
});

export const membershipInternalModule = defineModule({
  name: 'membership-internal',
  prefix: '/internal/membership',
  routes: membershipInternalRoutes,
});

export { ADMIN_MEMBERSHIP_TAG, MEMBERSHIP_TAG } from './membership.docs.js';
export type { MembershipService, OrderFact } from './membership.service.js';
export {
  addDays,
  addMonthsIST,
  counted,
  istMonthStart,
  type FactInput,
} from './membership.rules.js';
