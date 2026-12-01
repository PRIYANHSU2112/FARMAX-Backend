// Public API of the idempotency feature. Other features import ONLY from here.
export { idempotencyModule } from './idempotency.module.js';
export type {
  IdempotencyService,
  IdempotentCall,
  IdempotentResult,
} from './idempotency.service.js';
