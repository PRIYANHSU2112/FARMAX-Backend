# Monitoring (D-68): Grafana, Prometheus, Loki

Two places to look:

| Where                               | Who                  | What                                                                                                                                                                 |
| ----------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Admin panel › System Monitoring** | Super Admin (GLOBAL) | Green / amber / red card per service, Postgres / Redis / OpenSearch / RabbitMQ, **Top APIs** (slowest p95, most 5xx), Logs / Graphs links into Grafana, auto refresh |
| **Grafana** (own login)             | Ops / developers     | 4 dashboards: traffic lights, API speed and errors, live logs, queues                                                                                                |

```
every service ── /metrics ──► Prometheus ──┐
cAdvisor (containers) ───────► Prometheus ──┼──► Grafana (4 dashboards)
redis / rabbitmq / opensearch exporters ──►─┘
container logs ── Alloy (via read-only docker-socket-proxy) ──► Loki ──► Grafana
admin panel ── GET /v1/admin/system/overview ──► gateway ──► /health/live + /health/ready of every service
```

- Every service (gateway + 18) has `GET /metrics` on its **own port** (shared plugin in
  `@farmx/common`, `METRICS_ENABLED=1` by default): `http_requests_total` and
  `http_request_duration_seconds` by `service, method, route, status_code` (route = pattern such as
  `/admin/orders/:id`, never ids), plus Node.js CPU / heap / event-loop lag, plus each service's own
  metrics (notification queues, search tasks). The gateway never proxies `/metrics`, a request
  that came through a proxy (`X-Forwarded-For`) gets 404, and with `METRICS_TOKEN` set only
  `Authorization: Bearer <METRICS_TOKEN>` gets in (401 otherwise). Prometheus sends that header.
- Logs: one JSON line per API call — `"msg":"request completed"` (or `"slow request"`, warn) with
  `service`, `route`, `method`, `statusCode`, `ms`, `requestId`. No URL, query, IP or body.

### Admin page: graphs, alert, Top APIs and Grafana links

The page uses 3 gateway APIs (Super Admin GLOBAL): `overview` (live health), `top-apis` and
`metrics` (graphs).

- **Alert:** when a service is down, a red banner names it (blinking border + dot, `role="alert"`)
  and its card blinks. The sidebar's **System Monitoring** item shows a blinking red dot on every
  page (the same cached overview request, every 30 s, paused in a hidden tab). Degraded = amber
  banner; all fine = green "All systems operational". With "reduce motion" on, they stay steady.
- **Filters** (house filter panel): **Range** for the graphs (last 1 h / 6 h / 24 h / 7 d) and
  **Show** (all services / only problems).
- **Graphs:** `GET /v1/admin/system/metrics?range=1h|6h|24h|7d` — 7 fixed Prometheus queries
  (steps 60 s / 5 min / 15 min / 2 h; cached 30 s per range): service status timeline (one block
  per step, uptime %), services up, gateway traffic (success / 4xx / 5xx), p95 with the 200 ms
  target, error %, BullMQ waiting / failed, containers restarted (3+ = crash loop), memory per
  service.

- `GET /v1/admin/system/top-apis` (gateway, Super Admin GLOBAL) reads Prometheus
  (`PROMETHEUS_URL`, set to `http://prometheus:9090` in both compose files): the 10 slowest
  routes (p95, last 15 minutes, with call count) and the 10 routes with the most 5xx (last hour,
  with error %), per service. Fixed queries only; cached 15 s. Monitoring profile off →
  `available: false` and the page says the stack is needed.
- With `VITE_GRAFANA_URL` set, every service card has **Logs** (dashboard 3 filtered on the service)
  and **Graphs** (dashboard 2), and every Top APIs row has **Logs** (filtered on service + route).

## Local (Docker Desktop)

1. In `backend/.env` set `GRAFANA_ADMIN_PASSWORD=<something>` (the other `GRAFANA_*` have defaults).
2. `pnpm docker:monitoring` — the whole stack plus monitoring (heavy: about 1 GB RAM more).
3. Open http://localhost:3091, log in as `admin`. Home = **1. Traffic Lights**.

Stop: `pnpm docker:down`. Only the Grafana port is published.

## Server (Dokploy)

1. Dokploy › the backend compose › **Environment**: add
   `COMPOSE_PROFILES=monitoring`, `GRAFANA_ADMIN_PASSWORD=<strong password>`,
   `METRICS_TOKEN=<output of: openssl rand -hex 32>`
   (and `GRAFANA_ROOT_URL=https://grafana.<your-domain>`). Not in the git-tracked `.env`.
   The services and Prometheus read the same `METRICS_TOKEN`, so set it once and redeploy all.
   Without it every service logs `METRICS_TOKEN not set` at start.
2. **Deploy**. Prometheus, Loki, Alloy, cAdvisor, the exporters and Grafana start with the stack.
3. **Domains** › add `grafana.<your-domain>` → service `grafana`, port `3000`, HTTPS on. Dokploy
   adds the Traefik labels and the `dokploy-network` at deploy. Check:
   `docker network inspect dokploy-network | grep grafana`. If it is not there, use an SSH tunnel
   instead: `ssh -L 3091:127.0.0.1:3091 <server>` → http://localhost:3091.
4. Admin panel: build arg `VITE_GRAFANA_URL=https://grafana.<your-domain>` (Dokploy › admin app ›
   Build-time arguments), redeploy → the "Open Grafana" button appears.

**Postgres metrics:** production uses Neon, so there is no Postgres exporter by default (scraping
Neon every 15 s keeps its compute awake = cost). The Postgres light shows **n/a**; the admin page
shows the real database status (from every service's readiness check). For a self-hosted Postgres:
`COMPOSE_PROFILES=monitoring,monitoring-postgres` and `MONITORING_POSTGRES_DSN`.

**Grafana password** only applies on Grafana's first start. To change it later:

```
docker compose -f docker-compose.prod.yml exec grafana grafana cli admin reset-admin-password '<new password>'
```

Grafana refuses to start while `GRAFANA_ADMIN_PASSWORD` is empty (no default password, no
anonymous access, no sign-up).

## The dashboards (folder "FarmX")

| Dashboard               | Answers                                                                                                                                                                                                          |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Traffic Lights**   | Are all apps up? Did a container restart (crash loop = 3+ in an hour)? Are users getting 5xx? Redis, RabbitMQ, OpenSearch up? CPU / RAM per container                                                            |
| **2. API Hits & Speed** | Hits per second, 4xx % / 5xx %, p95 time (green < 200 ms), unreachable services (502/503/504), slowest endpoints, endpoints with most errors, busiest endpoints, event-loop delay, heap                          |
| **3. Live Logs**        | Filter by service and level, paste a **request id** (every error response has `requestId`), free-text search (e.g. `/admin/orders`). Panels: errors with stack traces, slow calls, crash output (non-JSON lines) |
| **4. Queues & Workers** | BullMQ waiting / failed jobs per queue, notification deliveries and DLQ, events handled, RabbitMQ messages waiting, search index tasks                                                                           |

Typical checks:

- **Something is red on 1.** → open **3. Live Logs**, pick that service, level `error`.
- **A user reports an error** → ask for the request id → paste it in **3. Live Logs**.
- **Slow app** → **2.** "Slowest endpoints" shows which route and which service.
- **Jobs piling up** → **4.**; failed jobs are retried from the admin panel (Notifications › Failed
  deliveries, Search › Failed tasks).

The gateway only sees URL prefixes (`/v1/admin/orders/*`), so endpoint-level panels use each
service's own metrics; the gateway is used for totals and "unreachable" errors.

## Files

| File                                  | What                                                                                                                               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `infra/docker/compose.monitoring.yml` | All monitoring containers (profile `monitoring`), included by `compose.stack.yml` and `docker-compose.yml`                         |
| `infra/monitoring/prometheus.yml`     | Scrape targets. **New service → add `name:port` to `farmx-services`**                                                              |
| `infra/monitoring/loki.yml`           | Log store, 7 days (compactor retention, schema v13 + tsdb)                                                                         |
| `infra/monitoring/config.alloy`       | Log shipping: compose service → `container` label, Pino `level` label, `requestId` / `statusCode` / `route` as structured metadata |
| `infra/grafana/provisioning/`         | Data sources (Prometheus, Loki) and the dashboard folder                                                                           |
| `infra/grafana/dashboards/*.json`     | The 4 dashboards (read-only in the UI: change the JSON in git)                                                                     |

Retention: metrics 15 days (max 2 GB), logs 7 days.

## Security notes

- Alloy and cAdvisor read Docker through `docker-socket-proxy` (GET only), never the raw socket.
  cAdvisor still runs `privileged` (it reads cgroups and the host filesystem read-only).
- `/metrics`: never through a proxy (404) and, with `METRICS_TOKEN`, Bearer token only (401;
  constant-time compare). The gateway's host port (`HOST_PORT`, 3090) is public, so the token is
  what protects its metrics. Prometheus reads the token from env into `/tmp/metrics-token` at start
  (`credentials_file`; Prometheus cannot read env vars in its config). Changing the token = change
  it in the env and redeploy the services and Prometheus together.
- **Prometheus target 401** (Traffic Lights: apps DOWN, target page "401 Unauthorized"): the
  services and Prometheus have different `METRICS_TOKEN` values; redeploy both.
- `GET /v1/admin/system/overview` checks the caller with auth-service `GET /me` (2 s timeout, so
  logout and revocation apply) and returns statuses only, never error text or hostnames.
