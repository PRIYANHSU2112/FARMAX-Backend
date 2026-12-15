/**
 * Vendor portal load test (D-79 P11). Runs against a RUNNING local stack through the gateway, never
 * production, and only when asked (not part of `pnpm test`). Every GET the portal calls without a path
 * parameter, by owner (vendor-service, warehouse-service, call-service, ads-service):
 *
 *   GATEWAY_URL=http://127.0.0.1:3000 VENDOR_TOKEN=… [VENDOR_ID=…] [FIELD_TOKEN=…] [ROUNDS=20] \
 *   [VENDOR_CONTAINER=farmx-vendor-service] pnpm --filter @farmx/vendor-service load
 *
 * VENDOR_TOKEN is the access token of a Vendor Admin (all vendor permissions); VENDOR_ID picks the
 * vendor when the user has several. Per group: count, statuses, p50 / p95 / max; a group misses when
 * p95 > 200 ms or any answer is 5xx (exit 1). `>50` marks groups above the 50 ms read aim.
 * Races are proven by the DB concurrency tests, not here.
 */
import { execFileSync } from 'node:child_process';

const GATEWAY = process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000';
const VENDOR = process.env.VENDOR_TOKEN ?? '';
const VENDOR_ID = process.env.VENDOR_ID ?? '';
const FIELD = process.env.FIELD_TOKEN ?? '';
const ROUNDS = Number(process.env.ROUNDS ?? 20);
const CONTAINER = process.env.VENDOR_CONTAINER ?? '';
const MEM_LIMIT_MB = 384;
const TARGET_MS = 200;

const log = (line: string) => process.stdout.write(`${line}\n`);

interface Res {
  status: number;
  ms: number;
}

const get = async (path: string, token: string): Promise<Res> => {
  const t0 = performance.now();
  const res = await fetch(`${GATEWAY}${path}`, {
    headers: { authorization: `Bearer ${token}`, ...(VENDOR_ID === '' ? {} : { 'x-vendor-id': VENDOR_ID }) },
  });
  await res.arrayBuffer().catch(() => undefined);
  return { status: res.status, ms: performance.now() - t0 };
};

/** Runs `n` tasks with at most `limit` in flight. */
const pool = async <T>(n: number, limit: number, task: (i: number) => Promise<T>): Promise<T[]> => {
  const out: T[] = new Array<T>(n);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, n) }, async () => {
      for (let i = next++; i < n; i = next++) out[i] = await task(i);
    }),
  );
  return out;
};

let missed = 0;
const report = (name: string, results: Res[]) => {
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor((p / 100) * ms.length))] ?? 0;
  const statuses = new Map<number, number>();
  for (const r of results) statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
  const ok = q(95) <= TARGET_MS && [...statuses.keys()].every((s) => s < 500);
  if (!ok) missed += 1;
  log(
    `${ok ? (q(95) > 50 ? '>50 ' : 'ok  ') : 'MISS'} ${name.padEnd(28)} n=${String(results.length).padStart(4)}  ` +
      `p50=${q(50).toFixed(0)}ms p95=${q(95).toFixed(0)}ms max=${(ms.at(-1) ?? 0).toFixed(0)}ms  ` +
      [...statuses].map(([k, v]) => `${String(k)}×${String(v)}`).join(' '),
  );
};

const istDay = (daysAgo: number) => new Date(Date.now() + 5.5 * 3_600_000 - daysAgo * 86_400_000).toISOString().slice(0, 10);
const range = `from=${istDay(29)}&to=${istDay(0)}`;
const V = '/v1/vendor';

const GROUPS: [string, string[]][] = [
  ['home (fan-out)', [`${V}/dashboard?${range}`, `${V}/search?q=nd`]],
  ['settlements', [`${V}/settlements/summary`, `${V}/settlements/payout-runs`, `${V}/settlements/deductions?month=${istDay(0).slice(0, 7)}`, `${V}/settlements/invoices`, `${V}/settlements/statement?month=${istDay(0).slice(0, 7)}`]],
  ['company + team', [`${V}/agreements`, `${V}/licences`, `${V}/licences/registry-checks`, `${V}/users`, `${V}/roles/matrix`, `${V}/scorecard`]],
  ['catalogue + product info', [`${V}/catalogue/items`, `${V}/product-info/uploads`]],
  ['procurement', [`${V}/quotations`, `${V}/purchase-orders`, `${V}/rate-card`]],
  ['liquidation', [`${V}/liquidation/batches`, `${V}/liquidation/ladder`, `${V}/liquidation/programmes`, `${V}/liquidation/day180-decisions`, `${V}/liquidation/combos/suggestions`, `${V}/liquidation/year-end-calendar`]],
  ['demand + reports', [`${V}/demand/skus`, `${V}/demand/replenishment-suggestions`, `${V}/reports`, `${V}/reports/schedules`]],
  ['stock (warehouse)', [`${V}/consignments`, `${V}/consignments/summary`, `${V}/inventory`, `${V}/inventory/summary`, `${V}/inventory/nodes`, `${V}/expiry/summary`, `${V}/expiry/batches`, `${V}/expiry/expired`, `${V}/expiry/six-month-unsold`, `${V}/damage-incidents`]],
  ['leads (call)', [`${V}/leads`, `${V}/leads/disputes`, `${V}/leads/funnel?${range}`, `${V}/reps/availability`]],
  ['ads', [`${V}/ads/overview`, `${V}/ads/bookings?limit=20`, `${V}/ads/campaigns?limit=20`, `${V}/ads/wallet`]],
  ['master', [`${V}/master/territories`, `${V}/master/reason-codes`, `${V}/master/product-categories`, `${V}/master/document-types`]],
];

const main = async () => {
  if (VENDOR === '') {
    log('VENDOR_TOKEN is not set: nothing to run');
    process.exitCode = 1;
    return;
  }
  log(`vendor portal load test → ${GATEWAY} (${String(ROUNDS)} rounds, 50 in flight)\n`);
  for (const [name, paths] of GROUPS) report(name, await pool(paths.length * ROUNDS, 50, (i) => get(paths[i % paths.length] ?? '', VENDOR)));
  if (FIELD !== '') {
    const paths = ['/v1/field/slots', '/v1/field/visits', '/v1/field/orders'];
    report('field app (call)', await pool(paths.length * ROUNDS, 50, (i) => get(paths[i % paths.length] ?? '', FIELD)));
  }

  if (CONTAINER !== '') {
    const mem = execFileSync('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}', CONTAINER]).toString().trim();
    const used = Number(/^([\d.]+)MiB/.exec(mem)?.[1] ?? Number.NaN);
    const ok = used < MEM_LIMIT_MB;
    if (!ok) missed += 1;
    log(`\n${ok ? 'ok  ' : 'MISS'} memory ${mem} (under ${String(MEM_LIMIT_MB)} MB)`);
  }

  log(missed === 0 ? '\nall targets met' : `\n${String(missed)} target(s) missed`);
  process.exitCode = missed === 0 ? 0 : 1;
};

await main();
