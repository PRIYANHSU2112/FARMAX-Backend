# Vet realtime contract (D-81)

For the FarmX Vet app and the farmer (customer) app. Socket.IO replaces the raw chat WebSocket
(`/v1/vet/chat/ws`), which keeps running until the farmer app has moved (`VET_LEGACY_WS_ENABLED`).

## Rules

1. **Postgres is the source of truth.** A chat message has a gap-free `seq` per conversation and is
   stored before the ack. The socket only carries it.
2. **Events can arrive twice or out of order.** Keep the newest per object:
   - chat messages by `(conversationId, seq)`
   - consult status by `at`
3. **On every (re)connect, call `sync`.** Connection-state recovery is off on purpose: a replayed
   room message could reach a vet who lost the consult while offline.
4. **Unsent messages stay in a local outbox.** Resend them after a reconnect with the **same**
   `clientMessageId`. The server answers `replayed: true` and never stores a message twice.

## Connect

| Step | Farmer app | Vet app |
|---|---|---|
| Token (single use, 60 s) | `POST /v1/vet/realtime/token` | `POST /v1/vet/doctor/realtime/token` |
| Catch-up over HTTP | `GET /v1/vet/me/sync?since=` | `GET /v1/vet/doctor/sync?since=` |

```js
import { io } from 'socket.io-client';
const socket = io(API_BASE_URL, {
  path: '/v1/vet/socket.io',
  transports: ['websocket'],          // no long-polling, so no sticky sessions
  auth: (cb) => getToken().then((t) => cb({ token: t.token }), () => cb({})), // fresh token per reconnect
  reconnectionDelay: 1000, reconnectionDelayMax: 30000, randomizationFactor: 0.5,
});
socket.on('connect', async () => {
  const r = await socket.timeout(10000).emitWithAck('sync', since ? { since } : {});
  if (r.ok) since = r.data.now;       // keep `now` for the next sync
  // then: refresh changed consults, re-subscribe open chats with afterSeq, resend the outbox
});
```

**Refused connections** (`connect_error`, `err.data.code`):
- `UNAUTHORIZED`: the token is bad or already used.
- `RATE_LIMITED`: too many sockets for this user.
- Origin not allowed: browsers only.

**Every ack** has the shape `{ ok: true, data }` or
`{ ok: false, error: { code, message, details? } }`. Wait at most 10 s for an ack, then show the
message as failed (tap to retry).

## Client → server events

| Event | Payload | Ack data |
|---|---|---|
| `sync` | `{ since? }` (ISO time; leave it out the first time) | `{ now, conversations: { items, hasMore }, consults: { items, hasMore }, rings: [] }` |
| `conv.subscribe` | `{ conversationId, afterSeq? }` | header + up to 100 messages after `afterSeq` + `hasMore` (page the rest over HTTP) |
| `conv.unsubscribe` | `{ conversationId }` | `{}` |
| `message.send` | `{ conversationId, clientMessageId, body?, attachments?: [mediaReceipt] }` | `{ message, replayed }` |
| `message.delivered` / `message.read` | `{ conversationId, seq }` | receipt |
| `typing` | `{ conversationId, state }`; at most 1 per 3 s; never stored, never echoed | — |
| `consult.subscribe` | `{ consultationId }` | `{ status }` |
| `queue.subscribe` | vets only; joins the instant queue room (one room for every vet) | `{}` |
| `presence.heartbeat` | vets only, every 30 s while online | `{}` |

- **Files never travel over the socket.** Upload them to media-service
  (`POST /v1/media/upload?purpose=vet_clinical`), then send the receipt.
- **An unknown event** is answered with `BAD_REQUEST`.

## Server → client events

| Event | Data | What to do |
|---|---|---|
| `ready` | `{}` | Connected and authenticated. |
| `message.new` | message (`conversationId`, `seq`, …) | Drop it if `seq` ≤ last seen. If `seq` > last + 1, re-read with `afterSeq`. |
| `receipt` | `{ conversationId, userId, role, lastDeliveredSeq, lastReadSeq }` | Tick marks. |
| `typing` | `{ conversationId, role, state }` | Show for 5 s at most. |
| `chat.updated` | `{ conversationId, lastSeq, preview }` | Chat list row and unread badge. |
| `consult.status` | `{ consultationId, consultNo, from, status, vetId, slotStart, reason, at }` | Drop it if `at` ≤ last seen. |
| `queue.request` | `{ consultId, no, mode, queuedAt, birdType, birds, ageDays, question, hasOrder, at }` (anonymous; the app `QueueItem` shape) | Vets: add it if `mode` is one of your own modes and you have not hidden it. Sent when a consult enters `WAITING` (new or requeued). |
| `queue.updated` | `{ consultationId, status, mode }` | Vets: remove the item when it leaves `WAITING`. |
| `queue.requeued` | `{ consultationId, why, reason }` | Vets: the consult left you (not started in time, or reassigned). The server has already removed you from its rooms. |
| `call.status` | call session status | Call screen. |
| `lab.updated` | `{ bookingId, … }` | Refresh the lab list. |
| `session.revoked` | `{}` | Sign out. The socket closes next. |

**Arrive in P4:** `call.ring`, `call.ended`, `call.answered_elsewhere`. **Not on the socket yet:**
`notice.new` and `badges`: the vet app reads them over HTTP (`GET /v1/notifications?app=VET`,
`GET /v1/vet/doctor/app/badges`) when a push arrives or a screen opens. This table is updated when
each one ships.

## Push (when the app is in the background)

- **Normal notices** go through notification-service as `app = VET` (vet app) or `app = CUSTOMER`
  (farmer app).
- **Register the device:** `POST /v1/notifications/devices`
  `{ token, platform, app, kind: 'FCM' | 'APNS_VOIP' }`.
- **Read the bell list:**
  - `GET /v1/notifications?app=VET`
  - `GET /v1/notifications/unread-count?app=VET`
- **Call rings and other urgent pushes** (P4) are data-only and high priority. They carry
  `type` and `expiresAt`. Ignore a ring after `expiresAt`, and show one ring per `sessionId`: the
  socket and the push can both deliver it.

## Limits

- **Message size:** 64 KB per message.
- **Sockets per user and events per socket:** the shared `@farmx/infra/realtime` limits
  (`DEFAULT_LIMITS`). Repeat offenders are disconnected.
- **Session check:** every `revalidateMs`. A revoked session, an unlinked vet or a suspended vet is
  sent `session.revoked`.

## Server operations

| Item | Value |
|---|---|
| Socket.IO path | `/vet/socket.io` |
| Gateway route | `/v1/vet/socket.io` and the legacy `/v1/vet/chat/ws`, both to `VET_SOCKET_URL` (default `VET_SERVICE_URL`) |
| Flags | `VET_SOCKET_ENABLED`, `VET_LEGACY_WS_ENABLED`, `REALTIME_RELAY_ENABLED` |
| Metrics | `vet_socket_connections{transport}`, `vet_legacy_ws_connections`, `vet_socket_events_total{type,result}`, `vet_socket_ack_seconds{type}`, `vet_outbox_unpublished` |
| Fan-out | Socket.IO and legacy sockets join the same `@farmx/infra/realtime` hub (one Redis stream). There is no separate Socket.IO adapter. |
| Leaving rooms | A vet who loses a consult is removed from its rooms on every replica (outbox event `room.leave` → hub `leave`). |
| Legacy socket | Remove it when `vet_legacy_ws_connections` has been 0 for 14 days after the farmer app ships. |
