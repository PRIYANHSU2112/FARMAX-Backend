// Public API of the seats feature (seat inventory per placement, scope, mandal and day).
import { defineModule } from '@farmx/common/server';
import { asClass } from 'awilix';

import { SeatsRepository } from './seats.repository.js';
import { SeatsService } from './seats.service.js';

declare module '@fastify/awilix' {
  interface Cradle {
    seatsRepository: SeatsRepository;
    seatsService: SeatsService;
  }
}

/** No routes: bookings hold, sell and release seats inside their own transactions. */
export const seatsModule = defineModule({
  name: 'seats',
  register: (container) => {
    container.register({
      seatsRepository: asClass(SeatsRepository).singleton(),
      seatsService: asClass(SeatsService).singleton(),
    });
  },
});

export type { SeatKey } from './seats.repository.js';
export type { DayLoad } from './seats.service.js';
