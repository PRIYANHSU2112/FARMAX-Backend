import type { RouteDocs } from '@farmx/common/server';

export const ASSISTANT_TAG = 'Assistant';

const AUTH =
  'Bearer access token of a `CUSTOMER` with full scope. Own conversations only (any other id answers 404). Staff tokens get 403.';

const TURN = {
  conversationId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9a01',
  turnId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9a02',
  seq: 1,
  text: 'Breeding ke liye yeh products hain, breeder feed aur supplements. Koi order karna hai?',
  blocks: [
    {
      type: 'products',
      productIds: ['0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8d01', '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d8d02'],
    },
  ],
  cartChanged: false,
  replayed: false,
};

export const ASSISTANT_DOCS = {
  send: {
    tag: ASSISTANT_TAG,
    summary: 'Send a message to the farmer assistant',
    description: [
      'One message = one turn. The assistant searches products, reads the user’s own orders, adds packs to the user’s cart (never places an order) and answers app-policy questions from the published FarmX policies. Speech-to-text happens on the device; send the recognised text.',
      '**Blocks** tell the app what to render under the reply: `products` (render cards for `productIds` with the normal product API) and `button` with `action` CHECKOUT (open checkout), VET_CALL (book a vet call) or SUPPORT (contact support). `cartChanged` true → refresh the cart badge.',
      '**Idempotency:** generate `clientMessageId` (UUID) once per message and reuse it on every retry. Same id + same body → the stored reply (`replayed: true`); same id + another body → 422; still running → 409 `TURN_IN_PROGRESS`. Omit `conversationId` to start a new conversation; send the returned one with every later message.',
      'One turn at a time per conversation (409 `TURN_IN_PROGRESS`). A turn takes 2–8 s (LLM-bound); the server gives up after 40 s with a retryable 503 `ASSISTANT_UNAVAILABLE` — retry with the same `clientMessageId`. A retry never adds to the cart twice: when a cart add was already attempted, the reply asks the user to check the cart.',
    ].join('\n\n'),
    auth: AUTH,
    rateLimit: '10 per user per minute · ASSISTANT_DAILY_LIMIT (default 50) per user per 24 h',
    requestExample: {
      clientMessageId: '0193a5f2-7c1e-7b2a-9f00-1a2b3c4d9a10',
      text: 'breeding ke product dikhao',
    },
    errors: [401, 403, 404, 409, 422, 429, 503],
    errorExamples: {
      409: {
        message: 'The assistant is still answering the previous message',
        details: { reason: 'TURN_IN_PROGRESS' },
      },
      503: [
        {
          summary: 'Temporary (retry with the same clientMessageId)',
          message: 'The assistant could not answer. Please try again.',
          details: { reason: 'ASSISTANT_UNAVAILABLE', retryable: true },
        },
        {
          summary: 'Turned off',
          message: 'The assistant is turned off',
          details: { reason: 'ASSISTANT_DISABLED', retryable: false },
        },
      ],
    },
    success: { status: 200, description: 'The reply', example: { success: true, data: TURN } },
  },
  conversations: {
    tag: ASSISTANT_TAG,
    summary: 'My assistant conversations',
    description:
      'Newest activity first, with the last message (masked) as a preview. Conversations are deleted 90 days after their last message.',
    auth: AUTH,
    rateLimit: '120 per user per minute',
    errors: [401, 403, 422],
    success: {
      status: 200,
      description: 'Conversations',
      paginated: true,
      example: {
        success: true,
        data: [
          {
            id: TURN.conversationId,
            createdAt: '2026-12-05T06:30:00.000Z',
            lastMessageAt: '2026-12-05T06:31:10.000Z',
            lastUserText: 'breeding ke product dikhao',
          },
        ],
        meta: { nextCursor: null, limit: 20 },
      },
    },
  },
  messages: {
    tag: ASSISTANT_TAG,
    summary: 'Messages of one of my conversations',
    description:
      'Newest first. `cursor` = the `nextCursor` of the previous page (older messages). `status` FAILED = the turn got no reply (the app may resend it with the same clientMessageId).',
    auth: AUTH,
    rateLimit: '120 per user per minute',
    errors: [401, 403, 404, 422],
    success: {
      status: 200,
      description: 'Turns (user message + reply)',
      paginated: true,
      example: {
        success: true,
        data: [
          {
            turnId: TURN.turnId,
            seq: 1,
            status: 'DONE',
            userText: 'breeding ke product dikhao',
            text: TURN.text,
            blocks: TURN.blocks,
            createdAt: '2026-12-05T06:31:05.000Z',
            finishedAt: '2026-12-05T06:31:10.000Z',
          },
        ],
        meta: { nextCursor: null, limit: 20 },
      },
    },
  },
  deleteConversation: {
    tag: ASSISTANT_TAG,
    summary: 'Delete one of my conversations',
    description:
      'Deletes the conversation and all its messages. 409 while a reply is still running.',
    auth: AUTH,
    rateLimit: '120 per user per minute',
    errors: [401, 403, 404, 409, 422],
    errorExamples: {
      409: {
        message: 'The assistant is still answering the previous message',
        details: { reason: 'TURN_IN_PROGRESS' },
      },
    },
    success: {
      status: 200,
      description: 'Deleted',
      example: { success: true, data: { deleted: true } },
    },
  },
} satisfies Record<string, RouteDocs>;
