// Public API of the tasks feature (D-79 staff work items).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { TasksRepository } from './tasks.repository.js';
import { tasksAdminRoutes } from './tasks.routes.js';
import { TasksService } from './tasks.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    tasksRepository: TasksRepository;
    tasksService: TasksService;
  }
}

export const tasksModule = defineModule({
  name: 'vendor-tasks',
  prefix: '/admin/vendors/tasks',
  register: (container) => {
    container.register({ tasksRepository: asClass(TasksRepository).singleton(), tasksService: asClass(TasksService).singleton() });
  },
  routes: tasksAdminRoutes,
});

export type { OpenTask } from './tasks.service.js';
