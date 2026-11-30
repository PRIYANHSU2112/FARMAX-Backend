// Public API of the chat feature. Other features import ONLY from here.
export { CHAT_AREA, HeaderSchema, MessageSchema } from './chat.docs.js';
export { chatDoctorModule, chatModule } from './chat.module.js';
export type { ChatService } from './chat.service.js';
export { WS_PATH } from './chat.socket.js';
export {
  CHAT_ROLES,
  type ChatPair,
  MESSAGE_KINDS,
  OUTBOX_TARGETS,
  SYSTEM_CARD_TYPES,
  type SystemCard,
} from './chat.types.js';
