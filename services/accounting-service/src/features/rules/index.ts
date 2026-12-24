import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { RulesRepository } from './rules.repository.js';
import { rulesInternalRoutes, rulesRoutes } from './rules.routes.js';
import { RulesService } from './rules.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    rulesRepository: RulesRepository;
    rulesService: RulesService;
  }
}

export type { RuleKey, RuleValue } from './rules.catalog.js';
export { type RuleSet, ruleOn } from './rules.service.js';

/** The CA's dated accounting choices. */
export const rulesModule = defineModule({
  name: 'rules',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      rulesRepository: asClass(RulesRepository).singleton(),
      rulesService: asClass(RulesService).singleton(),
    });
  },
  routes: rulesRoutes,
});

export const rulesInternalModule = defineModule({
  name: 'rules-internal',
  prefix: '/internal/accounting',
  register: () => undefined,
  routes: rulesInternalRoutes,
});
