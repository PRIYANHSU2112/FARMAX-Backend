/**
 * Warehouse load test (D-74 Phase 7, D-75 P6). Runs against a RUNNING local stack through the gateway, never
 * production. The token is a warehouse manager (inventory.view, fulfilment.view, warehouse.view at
 * WAREHOUSE_ID); LABEL_CODE is any generated label / unit QR there (scans are append-only).
 * Optional SHIPMENT_ID / TRIP_ID (a shipment / D-75 trip there) add the D-75 detail reads.
 *
 *   GATEWAY_URL=http://127.0.0.1:3000 WMS_TOKEN=… WAREHOUSE_ID=… LABEL_CODE=… \
 *   pnpm --filter @farmx/warehouse-service load
 *
 * 50 requests in flight, ROUNDS (20) per path. Each line prints count, statuses, p50 / p95 / max
 * against the D-74 targets (dashboards ≤ 200 ms, lists ≤ 200 ms, scan / search ≤ 200 ms); exit 1
 * when one is missed or any 5xx is seen. Receiving confirm, put-away confirm and count submit are
 * proven by the DB race tests (they need a fresh receiving / task per call).
 */
const GATEWAY = process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000';
const TOKEN = process.env.WMS_TOKEN ?? '';
const W = process.env.WAREHOUSE_ID ?? '';
const LABEL = process.env.LABEL_CODE ?? '';
const SHIPMENT = process.env.SHIPMENT_ID ?? '';
const TRIP = process.env.TRIP_ID ?? '';
const ROUNDS = Number(process.env.ROUNDS ?? 20);
const TARGET_MS = 200;

const log = (line: string) => process.stdout.write(`${line}\n`);

interface Res {
  status: number;
  ms: number;
}

const call = async (path: string, body?: unknown): Promise<Res> => {
  const t0 = performance.now();
  const res = await fetch(`${GATEWAY}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  await res.arrayBuffer();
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
    `${ok ? 'ok  ' : 'MISS'} ${name.padEnd(34)} n=${String(results.length).padStart(4)}  ` +
      `p50=${q(50).toFixed(0)}ms p95=${q(95).toFixed(0)}ms max=${(ms.at(-1) ?? 0).toFixed(0)}ms  ` +
      [...statuses].map(([k, v]) => `${String(k)}×${String(v)}`).join(' '),
  );
};

const PATHS: [string, string][] = [
  ['dashboard kpis', `/v1/wms/dashboard/kpis?warehouseId=${W}`],
  ['alerts open', `/v1/wms/alerts?status=OPEN&warehouseId=${W}`],
  ['stock products kpis', `/v1/wms/stock/products/kpis?warehouseId=${W}`],
  ['stock overview warehouses', '/v1/wms/stock/overview/warehouses'],
  ['stock products', `/v1/wms/stock/products?warehouseId=${W}&limit=20`],
  ['fulfilment kpis', `/v1/wms/fulfilment/dashboard/kpis?warehouseId=${W}`],
  ['receiving pending', `/v1/wms/receiving?tab=pending&warehouseId=${W}`],
  ['putaway tasks', `/v1/wms/putaway/tasks?warehouseId=${W}`],
  ['header search', '/v1/wms/search?q=CN-'],
  ['inbox badges', `/v1/notifications/unread-count?app=WAREHOUSE&warehouseId=${W}`],
  // D-75 (Figma v3): fulfilment control, picking, packing, dispatch, fleet.
  ['05.01 control summary', `/v1/wms/fulfilment/control/summary?warehouseId=${W}`],
  ['05.20 ops orders', `/v1/wms/fulfilment/ops/orders?tab=all&warehouseId=${W}`],
  ['06.01 pick & pack summary', `/v1/wms/fulfilment/pnp/summary?warehouseId=${W}`],
  ['06.02 open picks by zone', `/v1/wms/fulfilment/processing/by-zone?warehouseId=${W}`],
  ['06.42 waves', `/v1/wms/fulfilment/waves?warehouseId=${W}`],
  ['06.53 short picks', `/v1/wms/fulfilment/short-picks?warehouseId=${W}`],
  ['06.32 material stock', `/v1/wms/fulfilment/pack-materials/stock?warehouseId=${W}`],
  ['W11.01 dispatch board', `/v1/wms/dispatch/board?tab=ready&warehouseId=${W}`],
  ['07 dispatch kpis', `/v1/wms/dispatch/board/kpis?warehouseId=${W}`],
  ['W18.01 fleet board', `/v1/wms/dispatch/fleet/board?warehouseId=${W}`],
  ['W18.10 running cost', `/v1/wms/dispatch/fleet/running-cost?warehouseId=${W}`],
  ['W18.11 maintenance', `/v1/wms/dispatch/maintenance?warehouseId=${W}`],
  // D-77 (needs quality.view, cold_chain.view, returns.view, vendors.view too)
  ['W12.01 transfers', `/v1/wms/stock/transfers?warehouseId=${W}`],
  ['W12.01 transfer kpis', `/v1/wms/stock/transfers/kpis?warehouseId=${W}`],
  ['W15.01 exception kpis', `/v1/wms/fulfilment/exceptions/kpis?warehouseId=${W}`],
  ['W14.01 quarantine kpis', `/v1/wms/quarantine/kpis?warehouseId=${W}`],
  ['W14.04 near expiry', `/v1/wms/quarantine/expiry?bucket=0-30&warehouseId=${W}`],
  ['W10.01 cold dashboard', `/v1/wms/coldchain/dashboard?warehouseId=${W}`],
  ['W17 returns', `/v1/wms/returns?warehouseId=${W}`],
  ['W20.01 compliance queue', `/v1/wms/compliance/queue?warehouseId=${W}`],
  ['W19.01 ownership vendors', `/v1/wms/stock/ownership/vendors?warehouseId=${W}`],
];

const shipmentPaths = (id: string): [string, string][] => [
  ['05.07 pick plan', `/v1/wms/fulfilment/shipments/${id}/pick-plan`],
  ['06.07 pack order', `/v1/wms/fulfilment/shipments/${id}/packing`],
  ['W11.02 readiness', `/v1/wms/dispatch/shipments/${id}/readiness`],
];
const tripPaths = (id: string): [string, string][] => [
  ['W11.07 trip detail', `/v1/wms/dispatch/trips/${id}`],
  ['W11.05 checklist', `/v1/wms/dispatch/trips/${id}/checklist`],
  ['W18.04 load plan', `/v1/wms/dispatch/trips/${id}/load-plan`],
  ['W18.09 closure', `/v1/wms/dispatch/trips/${id}/closure`],
];

const main = async () => {
  if (TOKEN === '' || W === '') throw new Error('Set WMS_TOKEN and WAREHOUSE_ID');
  log(`warehouse load test → ${GATEWAY} (${String(ROUNDS)} rounds, 50 in flight)\n`);
  const paths = [
    ...PATHS,
    ...(SHIPMENT === '' ? [] : shipmentPaths(SHIPMENT)),
    ...(TRIP === '' ? [] : tripPaths(TRIP)),
  ];
  for (const [name, path] of paths) report(name, await pool(ROUNDS * 5, 50, () => call(path)));
  if (LABEL !== '') {
    report(
      'label scan (write)',
      await pool(ROUNDS * 5, 50, () => call('/v1/wms/labels/scan', { code: LABEL })),
    );
    report(
      'scan resolver',
      await pool(ROUNDS * 5, 50, () => call(`/v1/wms/scan?code=${encodeURIComponent(LABEL)}`)),
    );
  }
  log(missed === 0 ? '\nall targets met' : `\n${String(missed)} target(s) missed`);
  process.exitCode = missed === 0 ? 0 : 1;
};

await main();
