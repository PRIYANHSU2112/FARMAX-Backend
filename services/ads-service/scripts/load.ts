/**
 * Ads load test (D-73 Phase 6). Runs against a RUNNING local stack through the gateway, never
 * production. Tokens come from signing in as the `seed:local` people (vendor@farmx.local,
 * ad-ops@farmx.local) and as farmers whose farms are in the booked mandals:
 *
 *   GATEWAY_URL=http://127.0.0.1:3000 VENDOR_TOKEN=… ADMIN_TOKEN=… FARMER_TOKENS=t1,t2,… \
 *   ADS_CONTAINER=farmx-ads-service node --import tsx scripts/load.ts
 *
 * Scenarios (count, statuses, p50 / p95 / max against the plan's p95 targets; exit 1 when one is
 * missed):
 *   L1 farmer   serve every placement + post the views back (≤ 50 ms), 50 in flight
 *   L2 vendor   overview, bookings, campaigns, wallet (≤ 50 ms) and performance reports (≤ 200 ms)
 *   L3 admin    bookings, review queue, results (≤ 50 ms), stats and insights (≤ 200 ms)
 * Then, with ADS_CONTAINER set, `docker stats` must show the container under its 384 MB limit.
 * Races (last seat, wallet, money requests) are proven by the DB concurrency tests instead.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const GATEWAY = process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000';
const VENDOR = process.env.VENDOR_TOKEN ?? '';
const ADMIN = process.env.ADMIN_TOKEN ?? '';
const FARMERS = (process.env.FARMER_TOKENS ?? '').split(',').filter((t) => t !== '');
const ROUNDS = Number(process.env.ROUNDS ?? 20);
const CONTAINER = process.env.ADS_CONTAINER ?? '';
const MEM_LIMIT_MB = 384;

const log = (line: string) =>
  process.stdout.write(`${line}
`);

interface Res {
  status: number;
  body: { data?: unknown };
  ms: number;
}

const call = async (path: string, token: string, body?: unknown): Promise<Res> => {
  const t0 = performance.now();
  const res = await fetch(`${GATEWAY}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = (await res.json().catch(() => ({}))) as Res['body'];
  return { status: res.status, body: json, ms: performance.now() - t0 };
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
const report = (name: string, results: Res[], targetMs: number) => {
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const q = (p: number) => ms[Math.min(ms.length - 1, Math.floor((p / 100) * ms.length))] ?? 0;
  const statuses = new Map<number, number>();
  for (const r of results) statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
  const ok = q(95) <= targetMs && [...statuses.keys()].every((s) => s < 500);
  if (!ok) missed += 1;
  log(
    `${ok ? 'ok  ' : 'MISS'} ${name.padEnd(30)} n=${String(results.length).padStart(4)}  ` +
      `p50=${q(50).toFixed(0)}ms p95=${q(95).toFixed(0)}ms (≤ ${String(targetMs)}) max=${(ms.at(-1) ?? 0).toFixed(0)}ms  ` +
      [...statuses].map(([k, v]) => `${String(k)}×${String(v)}`).join(' '),
  );
};

const istDay = (daysAgo: number) =>
  new Date(Date.now() + 5.5 * 3_600_000 - daysAgo * 86_400_000).toISOString().slice(0, 10);
const range = `from=${istDay(29)}&to=${istDay(0)}`;
const PLACEMENTS = ['P1_HOME_HERO', 'P3_SPONSORED_PRODUCT', 'P4_FEED_CARD', 'P5_INTERSTITIAL'];

const reads = (token: string, paths: string[]) =>
  pool(paths.length * ROUNDS, 50, (i) => call(paths[i % paths.length] ?? '', token));

const main = async () => {
  log(`ads load test → ${GATEWAY} (${String(FARMERS.length)} farmers, ${String(ROUNDS)} rounds)\n`);

  if (FARMERS.length > 0) {
    const served = await pool(FARMERS.length * ROUNDS, 50, (i) =>
      call(
        `/v1/ads/serve?placement=${PLACEMENTS[i % PLACEMENTS.length] ?? ''}&limit=5`,
        FARMERS[i % FARMERS.length] ?? '',
      ),
    );
    report('L1 serve', served, 50);
    const events = await pool(served.length, 50, (i) => {
      const ads = (served[i]?.body.data ?? []) as { serveToken: string }[];
      const at = new Date().toISOString();
      return call('/v1/ads/events', FARMERS[i % FARMERS.length] ?? '', {
        events: ads.map((a) => ({
          eventId: randomUUID(),
          serveToken: a.serveToken,
          type: 'IMPRESSION',
          at,
        })),
      });
    });
    report(
      'L1 events',
      events.filter((_, i) => ((served[i]?.body.data ?? []) as unknown[]).length > 0),
      50,
    );
  }

  if (VENDOR !== '') {
    report(
      'L2 vendor lists',
      await reads(VENDOR, [
        '/v1/vendor/ads/overview',
        '/v1/vendor/ads/bookings?limit=20',
        '/v1/vendor/ads/campaigns?limit=20',
        '/v1/vendor/ads/wallet',
      ]),
      50,
    );
    report(
      'L2 vendor performance',
      await reads(VENDOR, [
        `/v1/vendor/ads/performance/summary?${range}`,
        `/v1/vendor/ads/performance/funnel?${range}`,
        `/v1/vendor/ads/performance/by-territory?${range}`,
      ]),
      200,
    );
  }

  if (ADMIN !== '') {
    report(
      'L3 admin lists',
      await reads(ADMIN, [
        '/v1/admin/ads/bookings?limit=50',
        '/v1/admin/ads/review-queue',
        `/v1/admin/ads/results?${range}&limit=50`,
      ]),
      50,
    );
    report(
      'L3 admin stats + insights',
      await reads(ADMIN, [
        `/v1/admin/ads/bookings/stats?${range}`,
        `/v1/admin/ads/wallets/stats?${range}`,
        `/v1/admin/ads/insights/revenue?${range}`,
        `/v1/admin/ads/insights/health?${range}`,
      ]),
      200,
    );
  }

  if (CONTAINER !== '') {
    const mem = execFileSync('docker', [
      'stats',
      '--no-stream',
      '--format',
      '{{.MemUsage}}',
      CONTAINER,
    ])
      .toString()
      .trim();
    const used = Number(/^([\d.]+)MiB/.exec(mem)?.[1] ?? Number.NaN);
    const ok = used < MEM_LIMIT_MB;
    if (!ok) missed += 1;
    log(`\n${ok ? 'ok  ' : 'MISS'} memory ${mem} (under ${String(MEM_LIMIT_MB)} MB)`);
  }

  log(missed === 0 ? '\nall targets met' : `\n${String(missed)} target(s) missed`);
  process.exitCode = missed === 0 ? 0 : 1;
};

await main();
