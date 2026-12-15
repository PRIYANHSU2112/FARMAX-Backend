# Warehouse API list #205–272: audit against built routes (D-79 P0 / P11)

Source: `Documents/FarmX – Vendor, Warehouse & Logistics API List - API List.csv`. The list uses
spec paths (`/wms/...`). The built routes are warehouse-service staff routes. The gateway path is
`/v1/wms/...`, and admin mirrors sit under `/v1/admin/wms/...`. These routes were checked against
the admin contract extract on 2026-12-15.

D-79 builds **only the vendor-touching gaps**: #214, #215 (P6), #245, #268 and #269 (P7). Every
other row was built earlier under the warehouse Figma plans (D-56 … D-78) with its own shape. Where
nothing matches, the row is a non-vendor gap: listed here, not built by D-79.

Status key:

- **BUILT**: a route does the job.
- **BUILT (shape)**: the job is done, but the path or shape differs from the list.
- **GAP**: not built; out of D-79 scope.
- **FUTURE**: needs an outside provider.

| #   | Listed                                  | Built route(s)                                                                                                                           | Status        |
| --- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 205 | GET /wms/nodes/{nodeId}/dashboard       | `GET /wms/dashboard/kpis`, `/ops-cards`, `/today-activity`, `/sla`; `/wms/fulfilment/dashboard/*`; `/wms/coldchain/dashboard`            | BUILT (shape) |
| 206 | GET /wms/nodes/{nodeId}/failover        | `GET /wms/routing/node-load` (load only); no degraded / closed banner route                                                              | GAP           |
| 207 | GET /wms/nodes/{nodeId}/handhelds       | none (no handheld device registry)                                                                                                       | GAP           |
| 208 | POST /wms/exceptions                    | `POST /wms/fulfilment/exceptions`; bin `POST /wms/storage/bins/:binId/exceptions`                                                        | BUILT (shape) |
| 209 | GET /wms/exceptions                     | `GET /wms/fulfilment/exceptions`                                                                                                         | BUILT (shape) |
| 210 | GET /wms/exceptions/{id}                | `GET /wms/fulfilment/exceptions/:id` (+ `/history`)                                                                                      | BUILT (shape) |
| 211 | POST /wms/gate-entries                  | `POST /wms/gate/entries`                                                                                                                 | BUILT (shape) |
| 212 | GET /wms/gate-entries                   | `GET /wms/gate/entries`, `/live`                                                                                                         | BUILT (shape) |
| 213 | GET /wms/gate-entries/{id}              | `GET /wms/gate/entries/:id`                                                                                                              | BUILT (shape) |
| 214 | POST …/verify-documents                 | `POST /wms/gate/entries/:id/verify-documents` (D-79 P6, emits `warehouse.vendor_documents_checked.v1`)                                   | BUILT         |
| 215 | POST …/notify-vendor                    | `POST /wms/gate/entries/:id/notify-vendor` (D-79 P6)                                                                                     | BUILT         |
| 216 | POST …/weigh-in                         | `POST /wms/gate/entries/:id/weighments` (one route for gross and tare)                                                                   | BUILT (shape) |
| 217 | POST …/weigh-out                        | `POST /wms/gate/entries/:id/weighments`                                                                                                  | BUILT (shape) |
| 218 | POST …/exit                             | `POST /wms/gate/entries/:id/exit`                                                                                                        | BUILT (shape) |
| 219 | POST /wms/receipts/scan-challan         | `PUT /wms/receiving/:id/challan` (typed / photo; no QR prefill)                                                                          | BUILT (shape) |
| 220 | POST /wms/receipts                      | `POST /wms/receiving`                                                                                                                    | BUILT (shape) |
| 221 | GET /wms/receipts/{id}                  | `GET /wms/receiving/:id`                                                                                                                 | BUILT (shape) |
| 222 | PATCH …/lines/{lineId}                  | `PUT /wms/receiving/:id/lines` (all lines at once)                                                                                       | BUILT (shape) |
| 223 | GET …/three-way-match                   | `GET /wms/receiving/:id/three-way-match` (calls vendor-service `/internal/procurement/match`, D-79 P6)                                   | BUILT (shape) |
| 224 | POST …/post                             | `POST /wms/receiving/:id/grn`, `/grn/submit` (emits `warehouse.grn_posted.v1` → vendor notice)                                           | BUILT (shape) |
| 225 | POST …/label-runs                       | `POST /wms/labels/jobs`; `POST /wms/stock/batches/:batchId/units/generate`                                                               | BUILT (shape) |
| 226 | GET /wms/label-runs/{id}                | `GET /wms/labels/jobs/:id` (+ `/manifest.csv`)                                                                                           | BUILT (shape) |
| 227 | POST …/print                            | print agent picks up jobs (`/retry`, `/cancel`); no separate print call                                                                  | BUILT (shape) |
| 228 | POST /wms/labels/{unitId}/affix-scan    | first scan at put-away (`POST /wms/putaway/tasks/:id/scan`)                                                                              | BUILT (shape) |
| 229 | POST /wms/labels/{unitId}/void          | `POST /wms/labels/reprint-requests` (void + reprint, approved)                                                                           | BUILT (shape) |
| 230 | POST /wms/labels/{unitId}/reprint       | `POST /wms/labels/:code/reprint`, `/wms/labels/reprint`                                                                                  | BUILT (shape) |
| 231 | GET /wms/trace/{qr}                     | `GET /wms/stock/units/:qrCode`; `GET /wms/stock/batches/:batchId/traceability`                                                           | BUILT (shape) |
| 232 | GET /wms/handheld/tasks                 | `GET /wms/putaway/tasks`, `/wms/counts`, pick plans per shipment                                                                         | BUILT (shape) |
| 233 | POST /wms/putaway/suggest               | `POST /wms/putaway/tasks/:id/suggest`                                                                                                    | BUILT (shape) |
| 234 | POST /wms/putaway/confirm               | `POST /wms/putaway/tasks/:id/confirm`, `/verify-bin`                                                                                     | BUILT (shape) |
| 235 | POST /wms/handheld/sync                 | none (scans are online, idempotent per call)                                                                                             | GAP           |
| 236 | GET /wms/pick-lists                     | `GET /wms/fulfilment/waves`, `/waves/:id/pick-path`                                                                                      | BUILT (shape) |
| 237 | GET /wms/pick-lists/{id}                | `GET /wms/fulfilment/shipments/:id/pick-plan` (FEFO assigned)                                                                            | BUILT (shape) |
| 238 | POST /wms/pick-tasks/{id}/scan          | `POST /wms/fulfilment/shipments/:id/pick/scan`                                                                                           | BUILT (shape) |
| 239 | POST /wms/damages                       | `POST /wms/stock/damage-incidents` (D-79 P7) + quarantine holds                                                                          | BUILT (shape) |
| 240 | GET /wms/nodes/{nodeId}/zones           | `GET /wms/storage/grid`                                                                                                                  | BUILT (shape) |
| 241 | GET /wms/zones/{zoneId}/bin-map         | `GET /wms/storage/grid`; vendor view `GET /v1/vendor/inventory/nodes/:nodeId/zones/:zoneId/bin-map` (D-79 P7, other vendors' bins blank) | BUILT (shape) |
| 242 | GET /wms/bins/{binId}                   | `GET /wms/storage/bins/:binId` (+ `/capacity`, `/history`)                                                                               | BUILT (shape) |
| 243 | GET /wms/zones/{zoneId}/temperature     | `GET /wms/coldchain/rooms/:zoneId`, `/wms/coldchain/readings`                                                                            | BUILT (shape) |
| 244 | POST /wms/bins/labels/print             | `POST /wms/labels/jobs` (bin label kind)                                                                                                 | BUILT (shape) |
| 245 | GET /wms/nodes/{nodeId}/storage-charges | `GET /wms/nodes/:nodeId/storage-charges` (D-79 P7)                                                                                       | BUILT         |
| 246 | POST /iot/sensors/readings              | `POST /iot/coldchain/readings` (device key)                                                                                              | BUILT (shape) |
| 247 | GET /wms/cold-pack/queue                | `GET /wms/fulfilment/shipments/:id/packing` (cold filter)                                                                                | BUILT (shape) |
| 248 | GET /wms/cold-pack/config               | `GET /wms/coldchain/packing/:shipmentId/spec`                                                                                            | BUILT (shape) |
| 249 | POST /wms/cold-pack/boxes               | packing routes of the shipment                                                                                                           | BUILT (shape) |
| 250 | GET /wms/dispatch/readiness             | `GET /wms/dispatch/shipments/:id/readiness`                                                                                              | BUILT (shape) |
| 251 | POST /wms/dispatch/{tripId}/verify      | `POST /wms/dispatch/trips/:id/load-plan/confirm`                                                                                         | BUILT (shape) |
| 252 | POST …/scan-out                         | `POST /wms/dispatch/trips/:id/scan-out`                                                                                                  | BUILT (shape) |
| 253 | POST …/weigh-check                      | `POST /wms/dispatch/trips/:id/weighbridge`                                                                                               | BUILT (shape) |
| 254 | GET /wms/cold-chain/in-flight           | `GET /wms/coldchain/dashboard`, excursions                                                                                               | BUILT (shape) |
| 255 | POST /iot/loggers/readings              | `POST /wms/coldchain/devices/:id/readings`, `/iot/coldchain/readings`                                                                    | BUILT (shape) |
| 256 | POST /wms/transfers                     | stock transfer requests (`/wms/stock/transfers…`, D-77)                                                                                  | BUILT (shape) |
| 257 | GET /wms/transfers                      | `GET /wms/stock/transfers`                                                                                                               | BUILT (shape) |
| 258 | GET /wms/transfers/{id}                 | `GET /wms/stock/transfers/:id`                                                                                                           | BUILT (shape) |
| 259 | POST …/scan-out                         | `POST /wms/stock/transfers/:id/scan-out`                                                                                                 | BUILT (shape) |
| 260 | POST …/scan-in                          | `POST /wms/stock/transfers/:id/receive`                                                                                                  | BUILT (shape) |
| 261 | POST /wms/cycle-counts                  | `POST /wms/counts`                                                                                                                       | BUILT (shape) |
| 262 | GET /wms/cycle-counts                   | `GET /wms/counts`                                                                                                                        | BUILT (shape) |
| 263 | POST …/counts                           | `GET /wms/counts/:id/lines` + count submit routes                                                                                        | BUILT (shape) |
| 264 | POST …/raise-exception                  | count variance → exception routes                                                                                                        | BUILT (shape) |
| 265 | GET /wms/quarantine                     | `GET /wms/quarantine/holds`                                                                                                              | BUILT (shape) |
| 266 | GET /wms/expiry-run                     | `GET /wms/quarantine/expiry`                                                                                                             | BUILT (shape) |
| 267 | GET /wms/recalls                        | quality-service `GET /quality/recalls` (+ `/trace`, `/notices`)                                                                          | BUILT (shape) |
| 268 | GET /wms/dispositions                   | `GET /wms/dispositions` (D-79 P7)                                                                                                        | BUILT         |
| 269 | POST /wms/dispositions/{id}/execute     | `POST /wms/dispositions/:id/execute` (D-79 P7)                                                                                           | BUILT         |
| 270 | POST /wms/coa-samples                   | quality-service `POST /quality/samples`                                                                                                  | BUILT (shape) |
| 271 | GET /wms/coa-samples                    | quality-service `GET /quality/samples`                                                                                                   | BUILT (shape) |
| 272 | POST /webhooks/lab/coa-results          | manual COA entry (`PUT /quality/coas/:id/results`) emits the suspend event                                                               | FUTURE        |

**Gaps outside D-79 (none touches vendor data):**

- #206 node failover banner;
- #207 handheld device registry;
- #235 offline scan sync.

They belong to a warehouse plan, not the vendor platform.
