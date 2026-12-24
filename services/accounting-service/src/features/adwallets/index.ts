import { defineModule } from '@farmx/common/server';

import { adWalletsRoutes } from './adwallets.routes.js';

export type { AdWalletRow } from './adwallets.routes.js';

/** Ad wallets next to the books (FR-FIN-11); ads-service owns them. */
export const adWalletsModule = defineModule({
  name: 'adwallets',
  prefix: '/admin/accounting',
  routes: adWalletsRoutes,
});
