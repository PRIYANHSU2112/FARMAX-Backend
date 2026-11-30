import { defineModule } from '@farmx/common/server';
import type { FarmFactsV1 } from '@farmx/infra/events';
import type { Cradle } from '@fastify/awilix';
import { asClass, asFunction } from 'awilix';

import type { EventHandlerMap } from '../../adapters/events.js';

import { ChatRepository } from './chat.repository.js';
import { chatDoctorRoutes, chatRoutes } from './chat.routes.js';
import { ChatService } from './chat.service.js';
import { ChatSocket } from './chat.socket.js';

declare module '@fastify/awilix' {
  interface Cradle {
    chatRepository: ChatRepository;
    chatService: ChatService;
    chatSocket: ChatSocket;
    chatEventHandlers: EventHandlerMap;
  }
}

const createChatEventHandlers = ({
  chatService,
}: Pick<Cradle, 'chatService'>): EventHandlerMap => ({
  'farm.facts_changed.v1': (event) => chatService.onFarmChanged(event.data as FarmFactsV1),
});

/** Farmer app `/vet`: chats + the chat WebSocket. */
export const chatModule = defineModule({
  name: 'chat',
  prefix: '/vet',
  register: (container) => {
    container.register({
      chatRepository: asClass(ChatRepository).singleton(),
      chatService: asClass(ChatService).singleton(),
      chatSocket: asClass(ChatSocket).singleton(),
      chatEventHandlers: asFunction(createChatEventHandlers).singleton(),
    });
  },
  routes: chatRoutes,
});

/** Doctor panel `/vet/doctor`: my chats. */
export const chatDoctorModule = defineModule({
  name: 'chat-doctor',
  prefix: '/vet/doctor',
  routes: chatDoctorRoutes,
});
