// Public API of the product-info feature (D-79 P5 #42–46: template, upload, row check, staff approval).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { ProductInfoRepository } from './product-info.repository.js';
import { productInfoAdminRoutes, productInfoVendorRoutes } from './product-info.routes.js';
import { ProductInfoService } from './product-info.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    productInfoRepository: ProductInfoRepository;
    productInfoService: ProductInfoService;
  }
}

export const productInfoAdminModule = defineModule({
  name: 'vendor-product-info-admin',
  prefix: '/admin/vendors/product-info',
  register: (container) => {
    container.register({
      productInfoRepository: asClass(ProductInfoRepository).singleton(),
      productInfoService: asClass(ProductInfoService).singleton(),
    });
  },
  routes: productInfoAdminRoutes,
});

export const productInfoVendorModule = defineModule({ name: 'vendor-product-info', prefix: '/vendor/product-info', routes: productInfoVendorRoutes });
