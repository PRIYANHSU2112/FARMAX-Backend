// Public API of the cart feature (the orders feature uses the checkout hooks on `cartService`).
export { cartInternalModule, cartModule } from './cart.module.js';
export { CART_TAG } from './cart.docs.js';
export type { CartService } from './cart.service.js';
