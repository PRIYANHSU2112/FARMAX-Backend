// Public API of the payments feature (Razorpay booking payments, top-ups, refunds to source).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { PaymentsRepository } from './payments.repository.js';
import { paymentsVendorRoutes } from './payments.routes.js';
import { PaymentsService } from './payments.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    paymentsRepository: PaymentsRepository;
    paymentsService: PaymentsService;
  }
}

export const paymentsModule = defineModule({
  name: 'payments',
  prefix: '/vendor/ads',
  register: (container) => {
    container.register({
      paymentsRepository: asClass(PaymentsRepository).singleton(),
      paymentsService: asClass(PaymentsService).singleton(),
    });
  },
  routes: paymentsVendorRoutes,
});

export { PAYMENT_GRACE_MS, PAYMENT_WINDOW_MS, type CheckoutView } from './payments.service.js';
export type { PaymentRow, SourceRefundRow } from './payments.repository.js';
export { checkoutExample, checkoutSchema } from './payments.docs.js';
