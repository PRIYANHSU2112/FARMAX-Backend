import { AppError, ErrorCode, ValidationError } from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import type { Caller } from '../../middleware/guards.js';
import type { InboxFilter, InboxRow } from '../approvals/index.js';
import { DOC_SERIES, type DocKind, docNo, docPeriod, docResets } from '../stock/index.js';

const DAY = 86_400_000;
const MAX_ROWS = 500;
/** Every inbox subject and who decides it (approval matrix: admin-only, tiered by size). */
const SUBJECTS = {
  STOCK_ADJUSTMENT: 'ADMIN',
  RECEIVING_VARIANCE: 'ADMIN',
  DEBIT_NOTE: 'ADMIN',
  GRN: 'ADMIN',
  RESTOCK: 'ADMIN',
  WRITE_OFF: 'QA_THEN_FINANCE',
  TRANSFER_CLAIM: 'ADMIN',
  LOSS_CASE: 'ADMIN',
  LABEL_REPRINT: 'ADMIN',
  PUTAWAY_OVERRIDE: 'SUPERVISOR',
  GATE_OVERRIDE: 'SUPERVISOR',
} as const;
export type InboxSubject = keyof typeof SUBJECTS;
export const INBOX_SUBJECTS = Object.keys(SUBJECTS) as InboxSubject[];
const RECEIVING_SUBJECTS: readonly InboxSubject[] = ['RECEIVING_VARIANCE', 'DEBIT_NOTE', 'GRN'];

/**
 * D-78 setup / shell reads for the warehouse panel: N03 my approval requests, N24 integration
 * status, N25 warehouse audit log, N29 number series. Each source feature owns its query.
 */
export class PortalSetup {
  constructor(
    private readonly deps: Pick<
      Cradle,
      | 'stockRepository'
      | 'receivingRepository'
      | 'restockRepository'
      | 'quarantineRepository'
      | 'transfersRepository'
      | 'lossCasesRepository'
      | 'labelsRepository'
      | 'floorRepository'
      | 'gateRepository'
      | 'coldchainRepository'
      | 'auditService'
      | 'authClient'
      | 'warehousesService'
    >,
  ) {}

  private scope(caller: Caller, warehouseId?: string): 'ALL' | readonly string[] {
    if (warehouseId !== undefined) {
      caller.access.require('warehouse.view', warehouseId);
      return [warehouseId];
    }
    return caller.access.scope('warehouse.view');
  }

  // ── N03 ──

  async inbox(
    caller: Caller,
    q: { warehouseId?: string; status?: InboxFilter['status']; subject?: InboxSubject },
    p: { page: number; limit: number },
  ) {
    const offset = (p.page - 1) * p.limit;
    if (offset + p.limit > MAX_ROWS)
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Narrow the filters to see older requests', 422, {
        details: { reason: 'PAGE_TOO_DEEP', maxRows: MAX_ROWS },
      });
    const f: InboxFilter = {
      userId: caller.userId,
      warehouseIds: this.scope(caller, q.warehouseId),
      ...(q.status === undefined ? {} : { status: q.status }),
    };
    const take = offset + p.limit;
    const want = (s: InboxSubject) => q.subject === undefined || q.subject === s;
    const d = this.deps;
    const none = Promise.resolve([] as InboxRow[]);
    const lists = await Promise.all([
      want('STOCK_ADJUSTMENT') ? d.stockRepository.inboxRows(f, take) : none,
      RECEIVING_SUBJECTS.some(want) ? d.receivingRepository.inboxRows(f, RECEIVING_SUBJECTS.filter(want), take) : none,
      want('RESTOCK') ? d.restockRepository.inboxRows(f, take) : none,
      want('WRITE_OFF') ? d.quarantineRepository.inboxRows(f, take) : none,
      want('TRANSFER_CLAIM') ? d.transfersRepository.inboxRows(f, take) : none,
      want('LOSS_CASE') ? d.lossCasesRepository.inboxRows(f, take) : none,
      want('LABEL_REPRINT') ? d.labelsRepository.inboxRows(f, take) : none,
      want('PUTAWAY_OVERRIDE') ? d.floorRepository.inboxRows(f, take) : none,
      want('GATE_OVERRIDE') ? d.gateRepository.inboxRows(f, take) : none,
    ]);
    const total = lists.reduce((a, l) => a + (l[0]?.total ?? 0), 0);
    const rows = lists
      .flat()
      .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime() || b.id.localeCompare(a.id))
      .slice(offset, offset + p.limit);
    const name = (await d.authClient.contacts([caller.userId]).catch(() => new Map<string, { fullName: string }>()))
      .get(caller.userId)?.fullName ?? null;
    return {
      items: rows.map((r) => ({
        subject: r.subject,
        id: r.id,
        refNo: r.refNo,
        title: r.title,
        warehouseId: r.warehouseId,
        requestedBy: { id: r.requestedBy, name },
        requestedAt: r.requestedAt.toISOString(),
        approverRole: (SUBJECTS as Partial<Record<string, string>>)[r.subject] ?? null,
        status: r.status,
        decidedAt: r.decidedAt?.toISOString() ?? null,
        deepLink: r.deepLink,
      })),
      nextCursor: null,
      limit: p.limit,
      page: p.page,
      total,
    };
  }

  // ── N24 ──

  async integrations(caller: Caller, warehouseId?: string) {
    const scope = this.scope(caller, warehouseId);
    const [iot, lastPrint] = await Promise.all([
      this.deps.coldchainRepository.gatewayHealth(scope),
      this.deps.labelsRepository.lastPrintAt(scope),
    ]);
    const hourAgo = Date.now() - 3_600_000;
    return [
      { key: 'ERP', label: 'ERP', purpose: 'Accounting / ERP sync', state: 'NOT_CONFIGURED', lastOkAt: null, note: 'No ERP connector exists yet (Future).' },
      { key: 'PAYMENT_GATEWAY', label: 'Payment gateway', purpose: 'Prepaid order payments', state: 'NOT_AVAILABLE', lastOkAt: null, note: 'Owned by payment-service; warehouses never collect money.' },
      { key: 'EWAY_API', label: 'E-way bill API', purpose: 'E-way bill generation', state: 'NOT_CONFIGURED', lastOkAt: null, note: 'E-way numbers are entered by hand on the shipment / transfer.' },
      { key: 'EINVOICE_API', label: 'E-invoice (IRN)', purpose: 'GST e-invoices', state: 'NOT_AVAILABLE', lastOkAt: null, note: 'Invoices are issued by order-service.' },
      {
        key: 'IOT_GATEWAY',
        label: 'Cold-chain sensors',
        purpose: '2–8 °C temperature loggers',
        state: iot.devices === 0 ? 'NOT_CONFIGURED' : iot.lastReadingAt !== null && iot.lastReadingAt.getTime() >= hourAgo ? 'CONNECTED' : 'DEGRADED',
        lastOkAt: iot.lastReadingAt?.toISOString() ?? null,
        note: `${String(iot.devices)} device(s); DEGRADED = no reading in the last hour.`,
      },
      {
        key: 'LABEL_PRINTER',
        label: 'Label printers',
        purpose: 'QR / batch labels',
        state: lastPrint === null ? 'NOT_CONFIGURED' : 'CONNECTED',
        lastOkAt: lastPrint?.toISOString() ?? null,
        note: 'Printers are not registered; the newest print job shows one works.',
      },
      { key: 'SMS', label: 'SMS', purpose: 'Driver / customer SMS', state: 'NOT_AVAILABLE', lastOkAt: null, note: 'Owned by notification-service.' },
      { key: 'WHATSAPP', label: 'WhatsApp', purpose: 'WhatsApp messages', state: 'NOT_CONFIGURED', lastOkAt: null, note: 'Not built yet (Future).' },
    ];
  }

  // ── N25 ──

  /**
   * Warehouse audit log. Callers with every warehouse and no filter see all rows; otherwise the
   * rows of people on the team of the warehouse(s) in scope.
   */
  async audit(
    caller: Caller,
    f: { warehouseId?: string; from?: string; to?: string; entityType?: string; actorId?: string },
    p: { page: number; limit: number },
  ) {
    const scope = this.scope(caller, f.warehouseId);
    const to = f.to ?? new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const from = f.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * DAY).toISOString().slice(0, 10);
    const start = new Date(`${from}T00:00:00+05:30`);
    const end = new Date(Date.parse(`${to}T00:00:00+05:30`) + DAY);
    if (end <= start || end.getTime() - start.getTime() > 92 * DAY)
      throw new ValidationError([{ path: 'querystring.from', message: 'from must be on or before to, at most 92 days' }]);
    // shortcut: scoped callers see rows by the CURRENT team of up to 20 warehouses; upgrade with a warehouseId column on the audit log.
    const actorIds =
      scope === 'ALL'
        ? undefined
        : [...new Set((await Promise.all(scope.slice(0, 20).map((w) => this.deps.authClient.scopeMembers(w)))).flat().map((m) => m.userId))];
    if (actorIds?.length === 0)
      return { items: [], nextCursor: null, limit: p.limit, page: p.page, total: 0, totalIsEstimate: false };
    const { rows, total } = await this.deps.auditService.search(
      {
        types: f.entityType === undefined ? null : [f.entityType],
        targetIds: null,
        from: start,
        to: end,
        ...(f.actorId === undefined ? {} : { actorId: f.actorId }),
        ...(actorIds === undefined || (f.actorId !== undefined && actorIds.includes(f.actorId)) ? {} : { actorIds }),
      },
      p.limit,
      (p.page - 1) * p.limit,
    );
    const items = rows.slice(0, p.limit);
    const names = await this.deps.authClient
      .contacts(items.flatMap((r) => (r.actorUserId === null ? [] : [r.actorUserId])))
      .catch(() => new Map<string, { fullName: string }>());
    return {
      items: items.map((r) => ({
        id: r.id,
        at: r.createdAt.toISOString(),
        actor: r.actorUserId === null ? null : { id: r.actorUserId, name: names.get(r.actorUserId)?.fullName ?? null, role: null },
        event: r.action,
        entityType: r.targetType,
        entityRef: r.targetId,
        result: 'SUCCESS',
        reason: r.reason,
      })),
      nextCursor: null,
      limit: p.limit,
      page: p.page,
      total: Math.min(total, 10_000),
      totalIsEstimate: total > 10_000,
    };
  }

  // ── N29 ──

  numbering() {
    const now = new Date();
    return (Object.entries(DOC_SERIES) as [DocKind, string][]).map(([key, label]) => ({
      key,
      label,
      prefix: `${key}-`,
      // Pick waves restart daily (WV-YYMMDD-NN), challans yearly (D-84), every other series monthly.
      example:
        key === 'WV'
          ? `WV-${new Date(now.getTime() + 330 * 60_000).toISOString().slice(2, 10).replaceAll('-', '')}-01`
          : docNo(key, docPeriod(key, now), 1),
      resetsEvery: docResets(key),
    }));
  }
}
