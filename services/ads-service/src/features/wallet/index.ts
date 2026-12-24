// Public API of the wallet feature (ad wallet: cash + bonus buckets, append-only ledger).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { WalletRepository } from './wallet.repository.js';
import { walletAdminRoutes, walletVendorRoutes } from './wallet.routes.js';
import { WalletService } from './wallet.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    walletRepository: WalletRepository;
    walletService: WalletService;
  }
}

export const walletModule = defineModule({
  name: 'wallet',
  prefix: '/vendor/ads/wallet',
  register: (container) => {
    container.register({
      walletRepository: asClass(WalletRepository).singleton(),
      walletService: asClass(WalletService).singleton(),
    });
  },
  routes: walletVendorRoutes,
});

export const walletAdminModule = defineModule({
  name: 'wallet-admin',
  prefix: '/admin/ads/wallets',
  routes: walletAdminRoutes,
});

export { type WalletMove, type WalletView, walletClosed } from './wallet.service.js';
export type { WalletRow } from './wallet.repository.js';
export { taxInside, taxTaken } from './wallet.rules.js';
