import type {
  EventEnvelope,
  LogisticsBankAccountStatusChangedV1,
  LogisticsCustodyChangedV1,
  LogisticsDocumentStatusChangedV1,
  LogisticsExceptionRaisedV1,
  LogisticsStatementStatusChangedV1,
  LogisticsTripAssignedV1,
} from '@farmx/infra/events';

import type { NotificationDraft } from '../notifications/index.js';
import type { Rule } from './events.rules.js';

/**
 * logistics-service events → driver-app pushes and staff alerts (D-67 Phase 8). Events carry ids
 * and the driver's login only; texts come from templates (`logistics.*`). One draft per state per
 * subject (dedupe), so a redelivered event never notifies twice. SMS waits for DLT (Future).
 */
type Draft = Pick<NotificationDraft, 'dedupeKey' | 'templateKey' | 'vars'> &
  Partial<Pick<NotificationDraft, 'priority' | 'category'>>;

const driver = (
  event: EventEnvelope,
  userId: string,
  entity: { type: string; id: string },
  d: Draft,
): NotificationDraft => ({
  source: 'event',
  sourceEventId: event.id,
  category: 'ACCOUNT',
  priority: 'NORMAL',
  channels: ['PUSH'],
  ...d,
  app: 'LOGISTICS',
  audience: { kind: 'users', userIds: [userId] },
  entityType: entity.type,
  entityId: entity.id,
  data: { entityType: entity.type, entityId: entity.id },
});

const rupees = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const DOC_LABEL: Readonly<Record<string, string>> = {
  DRIVING_LICENCE: 'driving licence',
  COLD_CHAIN_TRAINING: 'cold-chain training certificate',
  AADHAAR: 'Aadhaar',
  PAN: 'PAN card',
  VEHICLE_INSURANCE: 'vehicle insurance',
  VEHICLE_PERMIT: 'vehicle permit',
  PUC: 'PUC certificate',
  VEHICLE_FITNESS: 'fitness certificate',
};

const STATEMENT_TEMPLATE: Readonly<Record<string, string>> = {
  APPROVED: 'logistics.statement_approved',
  PAID: 'logistics.statement_paid',
  ON_HOLD: 'logistics.statement_on_hold',
  PAYOUT_FAILED: 'logistics.statement_payout_failed',
  // D-84: the bank sent a payment back; the driver checks the account, the warehouse pays again.
  PAYMENT_RETURNED: 'logistics.statement_payout_failed',
};

const BANK_TEMPLATE: Readonly<Record<string, string>> = {
  ACTIVE: 'logistics.bank_active',
  FAILED: 'logistics.bank_failed',
  AWAITING_APPROVAL: 'logistics.bank_change_requested',
  REJECTED: 'logistics.bank_change_rejected',
};

/** Money exceptions go to finance; the rest to the node's control tower (LOG). */
const PAYOUT_EXCEPTIONS = new Set(['PAYOUT_FAILED', 'PAYOUT_QUEUED_LOW_BALANCE']);

export const LOGISTICS_RULES: Readonly<Record<string, Rule>> = {
  'logistics.trip_assigned.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as LogisticsTripAssignedV1;
      return [
        driver(
          event,
          d.userId,
          { type: 'trip', id: d.tripId },
          {
            dedupeKey: `logistics.trip_assigned:${d.tripId}:${d.driverId}:${event.id}`,
            templateKey: 'logistics.trip_assigned',
            priority: 'HIGH',
            category: 'SYSTEM',
            vars: { tripNo: d.tripNo },
          },
        ),
      ];
    },
  },
  'logistics.document_status_changed.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as LogisticsDocumentStatusChangedV1;
      if (d.userId === null || d.change === 'SUBMITTED') return [];
      return [
        driver(
          event,
          d.userId,
          { type: 'driver_document', id: d.documentId },
          {
            dedupeKey: `logistics.document:${d.documentId}:${d.change}:${d.validUntil ?? ''}`,
            templateKey: `logistics.document_${d.change.toLowerCase()}`,
            priority: d.change === 'EXPIRED' || d.change === 'REJECTED' ? 'HIGH' : 'NORMAL',
            vars: { document: DOC_LABEL[d.docType] ?? d.docType, validUntil: d.validUntil ?? '' },
          },
        ),
      ];
    },
  },
  'logistics.custody_changed.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as LogisticsCustodyChangedV1;
      if (d.userId == null || (d.status !== 'ACCEPTED' && d.status !== 'REJECTED')) return [];
      return [
        driver(
          event,
          d.userId,
          { type: 'custody', id: d.custodyId },
          {
            dedupeKey: `logistics.custody:${d.custodyId}:${d.status}:${event.id}`,
            templateKey:
              d.status === 'ACCEPTED' ? 'logistics.custody_accepted' : 'logistics.custody_rejected',
            priority: 'HIGH',
            category: 'SYSTEM',
            vars: { what: d.kind === 'PICKUP' ? 'pickup' : 'node drop' },
          },
        ),
      ];
    },
  },
  'logistics.statement_status_changed.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as LogisticsStatementStatusChangedV1;
      const templateKey = STATEMENT_TEMPLATE[d.status];
      if (d.userId === null || templateKey === undefined) return [];
      return [
        driver(
          event,
          d.userId,
          { type: 'statement', id: d.statementId },
          {
            dedupeKey: `logistics.statement:${d.statementId}:${d.status}:${event.id}`,
            templateKey,
            category: 'PAYMENT',
            priority:
              d.status === 'PAYOUT_FAILED' || d.status === 'PAYMENT_RETURNED' ? 'HIGH' : 'NORMAL',
            vars: { date: d.date, amount: rupees(d.payablePaise) },
          },
        ),
      ];
    },
  },
  'logistics.bank_account_status_changed.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as LogisticsBankAccountStatusChangedV1;
      const templateKey = BANK_TEMPLATE[d.status];
      if (d.userId === null || templateKey === undefined) return [];
      return [
        driver(
          event,
          d.userId,
          { type: 'bank_account', id: d.bankAccountId },
          {
            dedupeKey: `logistics.bank:${d.bankAccountId}:${d.status}`,
            templateKey,
            // A bank change is a security notice: it ignores opt-outs.
            category: d.isChange ? 'SECURITY' : 'ACCOUNT',
            priority: d.isChange ? 'CRITICAL' : 'NORMAL',
            vars: { what: d.isChange ? 'new bank account' : 'bank account' },
          },
        ),
      ];
    },
  },
  'logistics.exception_raised.v1': {
    needsOrder: false,
    build: (event) => {
      const d = event.data as LogisticsExceptionRaisedV1;
      if (d.severity !== 'HIGH' && d.severity !== 'CRITICAL') return [];
      const money = PAYOUT_EXCEPTIONS.has(d.type);
      return [
        {
          source: 'event',
          sourceEventId: event.id,
          dedupeKey: `logistics.exception:${d.exceptionId}`,
          category: 'SYSTEM',
          priority: d.severity === 'CRITICAL' ? 'CRITICAL' : 'HIGH',
          channels: ['PUSH'],
          app: money || d.warehouseId === null ? 'ADMIN' : 'WAREHOUSE',
          audience: money
            ? { kind: 'permission', permission: 'logistics.statements_approve' }
            : {
                kind: 'permission',
                permission: 'logistics.exceptions_manage',
                warehouseId: d.warehouseId,
              },
          templateKey: 'logistics.exception_raised',
          vars: { type: d.type.toLowerCase().replaceAll('_', ' '), severity: d.severity },
          entityType: 'logistics_exception',
          entityId: d.exceptionId,
          data: { entityType: 'logistics_exception', entityId: d.exceptionId, tripId: d.tripId },
        },
      ];
    },
  },
};
