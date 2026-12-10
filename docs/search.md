# search-service (:3017) — unified search (D-66, delivery 1) + farmer assistant (D-70, delivery 2)

One search for products, medicines, diseases, warehouses, inventory, orders and prescriptions.
Exact, keyword, semantic and hybrid modes on **OpenSearch 3.x**, kept in sync from the owner
services over RabbitMQ. Delivery 2 (separate plan) adds verified KB documents, the RAG assistant,
citations and conversations.

## Architecture

```
owner write ──outbox──► RabbitMQ ──► search-service inbox (dedupe by event id)
                                        │  upsert SearchIndexTask (generation + 1)
                                        ▼
                               worker (1 s poll, ≤ 50 per batch, lease 2 min)
                                        │  GET /internal/<owner>/search-docs?ids=…   (one REPEATABLE READ snapshot, asOf µs)
                                        │  OpenAI embeddings (products, diseases; reused by content hash)
                                        │  fence (renew lease) → _bulk  version = asOf, external_gte
                                        ▼
                         OpenSearch  alias farmx-<name> → farmx-<name>-v<N>
                                        ▲
         GET /v1/search ── gateway (appends client IP) ── search-service (ACL from the token)
```

- **Postgres** (shared `farmx` DB, search tables only): `search_index_tasks`, `search_audit_logs`
  (append-only), `search_query_logs` (analytics + history). **OpenSearch** holds the searchable
  copies and vectors (derived data: an admin reindex rebuilds it). **Redis**: rate limits, query
  vectors (7 d), anonymous suggestions (60 s).
- **Events are triggers, not data.** Every task re-reads the owner, so ordering, duplicates and
  missed fields never matter. The owner answers `{ asOf, docs, deleted, nextAfter }`; `asOf` (the
  owner DB clock at the start of a REPEATABLE READ snapshot, µs, string) is the OpenSearch external
  version of every doc and delete in that page.

## Indexes

| Alias                                           | Owner route                                                                                 | Triggered by                                                                                                  | Visible to                                                        | Mode (`auto`)               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------- |
| `farmx-products` (+ `medicines` = `isMedicine`) | product `/internal/products/search-docs?kind=product`                                       | `product.variant_*`, `published`, `suspended`, `rating_changed`, **`product.updated.v1`**                     | anonymous / customers: `isPublic`; `catalogue.view` (GLOBAL): all | hybrid                      |
| `farmx-diseases`                                | product `…/search-docs?kind=disease`                                                        | **`product.disease_changed.v1`**                                                                              | same as products                                                  | hybrid                      |
| `farmx-warehouses`                              | warehouse `/internal/wms/warehouses/search-docs`                                            | `warehouse.upserted.v1`                                                                                       | `warehouse.view` (GLOBAL or per warehouse)                        | keyword                     |
| `farmx-inventory` (warehouse × variant)         | warehouse `/internal/wms/stock/search-docs` + product `/internal/products/variants` (names) | `warehouse.stock_changed.v1`; `stock_cutover` (ACTIVE / ROLLED_BACK) → full reindex; product rename → fan-out | `inventory.view` (GLOBAL or per warehouse)                        | keyword                     |
| `farmx-orders`                                  | order `/internal/orders/search-docs`                                                        | `order.*.v1`: placed, paid, confirmed, rejected, cancelled, failed, delivered, delivery_updated               | customer: own; `orders.view` (GLOBAL)                             | keyword                     |
| `farmx-prescriptions`                           | vet `/internal/vet/search-docs`                                                             | `vet.prescription_issued.v1`                                                                                  | farmer: own; `vets.consult`: issued by them; `vets.view` (GLOBAL) | keyword, **never embedded** |

- **What "deleted" means:** products / diseases / warehouses: soft-deleted or missing (DRAFT,
  SUSPENDED and inactive rows stay with `isPublic=false`); inventory: summary row missing (zero
  stock stays); orders: missing; prescriptions: missing or never issued (DRAFT).
- **No PII in the index:** no names, phones or streets. Orders carry district + PIN and line
  names (historical snapshots); prescriptions carry Rx no, dates and product names (no diagnosis,
  doses or status — vet-service shows the live status). Owner ACL ids (`customerUserId`,
  `farmerUserId`, `vetUserId`) are filters only and are never returned.
- **Analysis:** English stemming, a `.hi` subfield with the built-in Hindi analyzer, Hinglish
  search-time synonyms (`khad↔fertilizer`, `dawai↔medicine`, `teeka↔vaccine`, `murgi↔poultry`, …;
  list in `indexing.indexes.ts`, a change needs a reindex), typo tolerance (`fuzziness: AUTO`, text
  fields only), `search_as_you_type` titles. No Telugu.
- **Vectors:** OpenAI `text-embedding-3-small`, 512-d, lucene HNSW cosine. Each index's `_meta`
  stores model + dims; when env differs, search and worker both skip vectors (keyword +
  `degraded`) until an admin reindex re-embeds. The content hash includes model + dims.
- Single node: `number_of_replicas: 0`, `refresh_interval: 1s`, `gc_deletes: 10m` (longer than the
  lease, so a fenced-out writer can never revive a deleted doc).

## Sync guarantees

| Case                       | Rule                                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Burst of events            | one row per entity; `generation + 1`; one write                                                                               |
| Event while RUNNING        | row stays RUNNING (never stolen); finish → DONE only if `generation` unchanged, else PENDING now                              |
| Worker crash               | claim also takes RUNNING rows whose lease expired; attempts counted at claim → FAILED after 8                                 |
| Lost lease                 | heartbeat 30 s + fence before every bulk / alias swap (`… AND "leaseToken" = $t RETURNING id`); every finish update is fenced |
| Stale / out-of-order write | `external_gte` with `asOf`; bulk 409 and delete 404 = success                                                                 |
| Failures                   | backoff 30 s → 1 h, FAILED after 8; the next event revives a FAILED task                                                      |
| OpenAI or OpenSearch down  | the task retries; search falls back to keyword (`degraded`) or answers 503                                                    |

## APIs (all in the gateway Swagger)

| Method       | Gateway path                                                                          | Who                                                              |
| ------------ | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| GET          | `/v1/search?q&types&mode&limit&cursor` (mode: auto, exact, keyword, semantic, hybrid) | anonymous (300/min/IP), customers + staff (120/min)              |
| GET          | `/v1/search/suggest?q`                                                                | anyone (600/min) — not logged                                    |
| GET · DELETE | `/v1/search/history`                                                                  | signed-in customer or staff                                      |
| GET          | `/v1/admin/search/indexes`                                                            | `search.admin` (GLOBAL)                                          |
| POST         | `/v1/admin/search/indexes/{name}/reindex`                                             | `search.admin`; 409 `REINDEX_IN_PROGRESS` while queued / running |
| GET · POST   | `/v1/admin/search/tasks` · `/tasks/retry`                                             | `search.admin`                                                   |
| POST         | `/v1/admin/search/tasks/{id}/retry` (reason)                                          | `search.admin`; 409 `TASK_NOT_FAILED` unless FAILED; audited     |
| GET          | `/v1/admin/search/analytics?from&to` (India days, `to` inclusive, ≤ 92 days)          | `search.admin`; rates as `*Pct` (0–100)                          |

Results come **grouped by type** (one parallel `_search` per type; scores of different types are
never compared). One type → up to 50 cards + `nextCursor`; several types → up to 20 each. Paging
stops at 100 results (hybrid `pagination_depth` = kNN `k` = 100). The ACL filter is built from the
token only and sits inside both the BM25 query and the kNN pre-filter (never `post_filter`).
`auto` decides per type: a code (FXP-, ORD-, RX-, SKU, barcode) → keyword with exact-code boost
(never embedded); products / diseases → hybrid; the rest → keyword. Queries are masked (phones,
emails, long digit runs) before they are logged or sent to OpenAI.

Internal (service token, never routed): `/metrics` (Prometheus) on :3017, and the owner routes above.

## Admin panel

Branch `feat/admin-panel-upgrade` (uncommitted). Contract regenerated for search-service; `check:api`
binds all 6 search admin ops (no NO_UI entries) and the 3 staff ops via `PANEL_OPS`.

- **Global search** (TopBar button, Ctrl/⌘ K or `/`): `src/features/search/`. Lazy chunk (~4 KB
  gzip, warmed after 1.5 s / on hover), 250 ms debounce, aborted stale requests, 30 s cache,
  recent searches + Clear. Chips and requested `types` are only the types whose admin list the
  user may open. Each result deep-links to the owning screen with `?open=<id>` (stock:
  `/inventory/products?warehouseId=<w>&open=<variantId>`) and the drawer read is prefetched.
- **Search module** (`search.admin`): `/search` Indexes (rebuild with reason; polls every 15 s only
  while a reindex is PENDING / RUNNING; OpenSearch disk %), `/search/tasks` Failed tasks (row / bulk
  retry, retry all of a type), `/search/analytics` (date range; KPIs, mode mix, top and
  zero-result queries).
- **Engine additions** (reusable): LivePage `?open=` + scope from the URL, `Panel.rows`, `LiveDef.poll`.
- **Not yet verified live** (2026-12-02: Docker / WSL hung on this PC). Steps: start Docker
  postgres + redis-cache + opensearch, `pnpm db:seed` on the local DB, run gateway + auth-service
  - search-service with the local `DATABASE_URL`, `npm run dev` in `admin-panel`, sign in, reindex
    each index, then try Ctrl K and the three screens.

## Configuration

| Variable                            | Default                  | Notes                                                            |
| ----------------------------------- | ------------------------ | ---------------------------------------------------------------- |
| `SEARCH_SERVICE_PORT`               | 3017                     |                                                                  |
| `OPENSEARCH_URL`                    | `http://localhost:9200`  | compose: `http://opensearch:9200`                                |
| `OPENAI_API_KEY`                    | —                        | unset → keyword-only search; vectors fill in on the next reindex |
| `OPENAI_EMBEDDING_MODEL`            | `text-embedding-3-small` | changing it (or the dims) needs a reindex of products + diseases |
| `EMBEDDING_DIMENSIONS`              | 512                      |                                                                  |
| `EMBED_TIMEOUT_MS`                  | 800                      | query-embedding budget; tune with the degraded rate              |
| `WORKER_ENABLED` / `EVENTS_ENABLED` | on (off in tests)        | every replica bootstraps and refreshes index state               |
| `INTERNAL_SERVICE_TOKEN`            | —                        | required for hydration                                           |

## Runbook

- **First start / empty indexes:** the service creates `farmx-<name>-v1` + aliases + the
  `farmx-hybrid` pipeline. Existing data is not indexed by events alone: run a reindex of every
  index once (`POST /v1/admin/search/indexes/{name}/reindex`, reason required).
- **Reindex** (mapping, analyzer, synonym or model change; `reindexNeeded` in the index list):
  builds v(N+1) from owner pages, swaps the alias atomically, re-queues everything changed during
  the run, drops the old version. Search keeps serving the old version until the swap. A crashed
  reindex resumes from its saved cursor.
- **Failed tasks:** `GET /v1/admin/search/tasks?status=FAILED` shows `lastError`; fix the owner,
  then `POST /tasks/retry` with `type` or `ids`, or `POST /tasks/{id}/retry` for one task.
- **Disk:** metric `search_opensearch_disk_used_ratio` — alert at 0.85; at ~0.95 OpenSearch makes
  indexes read-only (`/health/ready` turns red, bulk items fail with `cluster_block_exception`).
  Free disk, then `PUT /farmx-*/_settings {"index.blocks.read_only_allow_delete": null}`.
- **OpenAI outage:** searches answer keyword with `degraded: true`; product / disease tasks retry
  with backoff (non-vector indexes are unaffected).
- **Other metrics:** `search_request_seconds{mode}`, `search_degraded_total`, `search_tasks{type,status}`,
  `search_embed_errors_total`, `search_task_failures_total`, `search_query_log_dropped_total`.

## Deploy checklist (not done; your call)

1. Server RAM: OpenSearch takes up to 2 GB (`mem_limit: 2g`, heap 1 GB). Host:
   `sysctl -w vm.max_map_count=262144` (persist in `/etc/sysctl.conf`) before the first start.
2. Dokploy env: `OPENAI_API_KEY`, `INTERNAL_SERVICE_TOKEN` (already shared). Optional
   `OPENSEARCH_VERSION`.
3. Migration `20261230100000_search_service` (applied to the local DB only — not Neon).
4. `pnpm db:seed` for the `search.admin` permission; grant it to a role.
5. After the first deploy: reindex all six indexes once.

## Farmer assistant (D-70, delivery 2)

The customer app's chat / voice assistant ("FarmX Sahayak", `ASSISTANT_NAME`). Code:
`src/features/assistant/`, LLM adapters `src/adapters/llm*.ts`. The app does speech-to-text on the
phone and sends text; the reply is text plus UI blocks.

**One turn:** idempotency (`userId` + `clientMessageId`) → turn lease on the conversation (60 s) →
masked text (phones, emails, UPI handles, long digit runs) → model loop (at most 5 model calls,
40 s deadline). The tools run inside search-service, as the user:

| Tool              | Does                                                                                                                                                   | Guards in code                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `search_products` | `GET /v1/search` logic (products, customer ACL, **not** written to the user's history) + product page for the top 5 (pack sizes, price, min / max qty) | compact result only                                                                                                                       |
| `show_products`   | `products` block                                                                                                                                       | ids must come from a search result in this conversation (last 6 turns)                                                                    |
| `add_to_cart`     | order-service `POST /cart/items` with the user's token                                                                                                 | known product + variant, not prescription, min ≤ quantity ≤ max, once per variant per turn; a PENDING intent is saved **before** the call |
| `my_orders`       | order-service `GET /orders?tab&limit`                                                                                                                  | order no, status, date, total, item count, first item — no address / phone                                                                |
| `show_button`     | `button` block: `CHECKOUT`, `VET_CALL`, `SUPPORT`                                                                                                      | deduped                                                                                                                                   |

Policy questions (delivery, returns, refunds, wallet, payment, account) are answered only from
`<app_policies>` in the system prompt (no search tool, no RAG — D-70 option A). Refusal, a cut-off
answer or more than 5 model calls → fixed "sorry" line + `SUPPORT`.

### APIs (customer token only; staff → 403)

| Method | Path                                        | Notes                                                                                                                                                                                      |
| ------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| POST   | `/v1/assistant/messages`                    | `{ conversationId?, clientMessageId (uuid), text 1–500 }` → `{ conversationId, turnId, seq, text, blocks[], cartChanged, replayed }`. 10 / min and `ASSISTANT_DAILY_LIMIT` / 24 h per user |
| GET    | `/v1/assistant/conversations`               | own conversations, newest first, cursor                                                                                                                                                    |
| GET    | `/v1/assistant/conversations/{id}/messages` | own turns, newest first, cursor = `seq`                                                                                                                                                    |
| DELETE | `/v1/assistant/conversations/{id}`          | 409 `TURN_IN_PROGRESS` while a reply is being made                                                                                                                                         |

### App integration guide

- **New chat:** send without `conversationId`; keep the returned `conversationId` for the next
  messages. One reply at a time per conversation: a second send while one runs → 409
  `TURN_IN_PROGRESS` (disable the send button until the reply comes).
- **Retries:** create `clientMessageId` (UUID) once per message the farmer sends and reuse it on
  every retry (timeout, network drop). Same id + same text → the stored reply (`replayed: true`),
  never a second cart add. Same id + different text → 422.
- **Errors:** 503 `details.reason`: `ASSISTANT_UNAVAILABLE` (`retryable: true`, retry the same
  message after 2–3 s) or `ASSISTANT_DISABLED` (hide the assistant entry point). 429 = limit
  reached (show "try later").
- **Blocks** (render under the text, in order): `{type: 'products', productIds: [...]}` → product
  cards (fetch them by id from the product APIs as usual); `{type: 'button', action}` →
  `CHECKOUT` opens the cart, `VET_CALL` opens Book a vet consult, `SUPPORT` opens Help & Support.
- **`cartChanged: true`** → refresh the cart badge.
- **Voice:** the reply is short and plain (no markdown, no lists), so read `text` aloud with the
  phone's TTS as is. Send the STT text as spoken (Hinglish, Hindi or English); the reply follows
  the farmer's language and script.
- A crashed turn that already tried a cart add is never re-run: the retry answers "cart check
  karein" + `CHECKOUT`.

### Editing `app-policies.md` (policy answers)

- File: `services/search-service/src/features/assistant/app-policies.md`, read once at start-up.
  **Draft written 2026-12-05 from the code defaults: needs business sign-off.** Missing or empty → every policy question gets "not sure"
  - `SUPPORT` (the assistant never invents a policy).
- Format: one `##` heading per topic (Delivery, Returns, Refunds, Wallet, Payment, Order cancel,
  Account delete, Contact); exact numbers (days, ₹ limits, times); short Q&A; English is fine.
- Keep it under 60 KB (a unit test fails above that; then move to per-category files, "A+" in
  Future).
- Change = edit, commit, deploy (restart). Each turn stores `policiesHash` (sha256 of the file), so
  a disputed answer can be traced to the exact text.

### Configuration

| Variable                 | Default           | Notes                                                                                                                        |
| ------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `ASSISTANT_ENABLED`      | true              | false = kill switch (503 `ASSISTANT_DISABLED`)                                                                               |
| `AI_PROVIDER`            | anthropic         | `openai` needs `OPENAI_API_KEY` + `OPENAI_CHAT_MODEL`                                                                        |
| `ANTHROPIC_API_KEY`      | —                 | empty = assistant off                                                                                                        |
| `ANTHROPIC_WORKSPACE_ID` | —                 | only for a key not scoped to a workspace (sent as `anthropic-workspace-id`); a workspace-scoped key needs nothing            |
| `ASSISTANT_MODEL`        | `claude-opus-5-5` | `claude-sonnet-5-5` / `claude-haiku-5-5` (Haiku: no server-side refusal fallback; disease questions may get the fixed reply) |
| `ASSISTANT_EFFORT`       | low               | low / medium / high                                                                                                          |
| `ASSISTANT_NAME`         | FarmX Sahayak     |                                                                                                                              |
| `ASSISTANT_DAILY_LIMIT`  | 50                | messages per user per 24 h                                                                                                   |
| `ASSISTANT_TURN_MS`      | 40000             | whole-turn deadline (must stay below the 60 s lease)                                                                         |

Cost (Opus 5.5, prompt cached): about $0.03–0.04 per message. Watch `cache_read` in
`assistant_tokens_total`; if it is often 0 in production, switch the prompt cache to the 1-hour TTL.

**Metrics:** `assistant_turn_seconds{outcome}`, `assistant_tool_calls_total{tool,outcome}`,
`assistant_llm_errors_total{provider,code}`, `assistant_tokens_total{kind}`,
`assistant_refusals_total`.

**Data:** `assistant_conversations`, `assistant_turns` (masked user text, reply, blocks, replay
items, cart intents, tokens, model). Hourly purge of turns older than 90 days; `user.deleted.v1`
removes all of a user's chats. Logs never hold message text.

**Eval (costs API money, run by hand):** `pnpm --filter @farmx/search-service eval:assistant [--only <case>]`
(loads `backend/.env`) — 20 cases (language, dose → vet,
off-topic, emergency, "pehla wala", 4 disease questions, 3 policy questions) with latency, model
calls per turn and early-exit rate.

**Deploy checklist (not done; your call):**

1. Migration `20261231190000_search_assistant` (not applied anywhere yet — local DB was down).
2. Dokploy env: `ANTHROPIC_API_KEY` (+ any non-default `ASSISTANT_*`).
3. Write and commit `app-policies.md`, then deploy.
4. Gateway deploy (new `/v1/assistant` prefix).
5. Run the eval once against the chosen model before turning it on for farmers.

## Future

Assistant: per-category policy files + `read_policy` tool (A+) · DB-edited policies with maker ≠
checker (B) · full KB + RAG for long manuals (C) · staff assistant · streaming replies · server
STT / TTS · admin conversation review + feedback · global daily cost cap · guest assistant.
Search: click tracking / CTR · popular-query suggestions ·
admin-editable synonyms · vendor-portal search · farm-supervisor delegates · OpenSearch auth / TLS
and multi-node · an autocannon load script against a deployed stack.
