import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { BooksRepository } from './books.repository.js';
import { booksRoutes } from './books.routes.js';
import { BooksService } from './books.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    booksRepository: BooksRepository;
    booksService: BooksService;
  }
}

/** Settings, Rebuild of the test books, months and their reopening. */
export const booksModule = defineModule({
  name: 'books',
  prefix: '/admin/accounting',
  register: (container) => {
    container.register({
      booksRepository: asClass(BooksRepository).singleton(),
      booksService: asClass(BooksService).singleton(),
    });
  },
  routes: booksRoutes,
});
