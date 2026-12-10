export const ALERT_TYPES = ['LOW_STOCK', 'OUT_OF_STOCK', 'EXPIRY', 'DELAYED', 'EXCEPTION', 'GATE_BLOCKED', 'BIN', 'COUNT_DUE', 'QUALITY', 'INVOICE', 'PACK_MATERIAL', 'REDELIVERY', 'MAINTENANCE_DUE'] as const;
export type AlertType = (typeof ALERT_TYPES)[number];
export const ALERT_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];
export const ALERT_STATUSES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

/**
 * One live condition a feature reports to the alerts sweep (D-74 W1 01.09). `dedupeKey` is stable
 * while the condition lasts; when a source stops reporting it, the sweep resolves the alert (AUTO).
 * `action` points at an existing route (restock prefill, FEFO allocate, exception, gate documents,
 * task priority, count).
 */
export interface AlertCandidate {
  warehouseId: string;
  type: AlertType;
  severity: AlertSeverity;
  dedupeKey: string;
  subject: { kind: string; id: string | null; label: string };
  detail: string;
  action: { label: string; kind: string; refId: string | null } | null;
}

/** A source of alert candidates and the types it is authoritative for (auto-resolve scope). */
export interface AlertSource {
  types: readonly AlertType[];
  candidates: () => Promise<AlertCandidate[]>;
}
