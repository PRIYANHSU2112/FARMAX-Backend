export type WorkArea = 'RECEIVING' | 'STORAGE' | 'PICKING' | 'DISPATCH';
export const WORK_AREAS: readonly WorkArea[] = ['RECEIVING', 'STORAGE', 'PICKING', 'DISPATCH'];

export type StaffDocType = 'ID_PROOF' | 'ADDRESS_PROOF' | 'PHOTO';
/** A member's documents are COMPLETE when every one of these is uploaded. */
export const REQUIRED_DOCS: readonly StaffDocType[] = ['ID_PROOF', 'ADDRESS_PROOF', 'PHOTO'];

/** Figma "module access" checkboxes → the permission keys behind them. */
export const MODULE_CATALOG = [
  { module: 'RECEIVING', label: 'Receiving (Inbound)', permissions: ['inventory.receive'] },
  { module: 'PICKING', label: 'Picking (Order fulfilment)', permissions: ['inventory.pick'] },
  {
    module: 'STOCK_CHANGES',
    label: 'Stock changes (Adjustment / Transfer)',
    permissions: ['inventory.transfer', 'inventory.exception_raise'],
  },
  { module: 'DISPATCH', label: 'Dispatch (Outbound)', permissions: ['logistics.dispatch_assign'] },
] as const;

export interface AddMemberInput {
  fullName: string;
  email: string;
  phone?: string | null;
  roleId: string;
  workAreas?: WorkArea[];
  shiftId?: string | null;
  jobTitle?: string | null;
}

export interface UpdateMemberInput {
  phone?: string | null;
  workAreas?: WorkArea[];
  shiftId?: string | null;
  jobTitle?: string | null;
  /** Change the member's role at this warehouse (grant the new one, remove the others). */
  roleId?: string;
  reason?: string;
}

/** W2.06 team table row. */
export interface MemberView {
  userId: string;
  fullName: string | null;
  email: string | null;
  phone: string | null;
  roles: { roleId: string; roleKey: string; roleName: string }[];
  /** Empty = all areas ("All Areas"). */
  workAreas: WorkArea[];
  shiftId: string | null;
  jobTitle: string | null;
  documentStatus: 'COMPLETE' | 'PENDING';
  documents: { docType: StaffDocType; uploadedAt: string }[];
  /** ACTIVE = holds a role here; INACTIVE = removed (kept for history). */
  status: 'ACTIVE' | 'INACTIVE';
  /** INVITED until the person accepts the emailed code. */
  accountStatus: 'INVITED' | 'ACTIVE' | 'SUSPENDED' | 'UNKNOWN';
}

// ── D-78 N02 / D12: one task list across features ──
export const TEAM_TASK_STATUSES = ['OPEN', 'IN_PROGRESS', 'NEEDS_REVIEW', 'DONE', 'CANCELLED'] as const;
export type TeamTaskStatus = (typeof TEAM_TASK_STATUSES)[number];
/** Pick & pack is one task (PICK). GENERAL = a free-form team task (D12). */
export const TEAM_TASK_TYPES = ['PICK', 'PUTAWAY', 'REPLENISH', 'BIN_TRANSFER', 'COUNT', 'GENERAL'] as const;
export type TeamTaskType = (typeof TEAM_TASK_TYPES)[number];
export const TEAM_TASK_PRIORITIES = ['URGENT', 'HIGH', 'STANDARD'] as const;
export type TeamTaskPriority = (typeof TEAM_TASK_PRIORITIES)[number];

/** Rows every source returns (normalised columns; `total` = rows matching before LIMIT). */
export interface TeamTaskRow {
  taskId: string;
  taskNo: string;
  type: TeamTaskType;
  title: string;
  refNo: string | null;
  assigneeId: string | null;
  priority: TeamTaskPriority;
  status: TeamTaskStatus;
  dueAt: Date | null;
  doneAt: Date | null;
  createdAt: Date;
  version: number;
  deepLink: string;
  total: number;
}
export interface TeamTaskFilter {
  warehouseId: string;
  statuses: readonly TeamTaskStatus[];
  assigneeId?: string;
  priority?: TeamTaskPriority;
  q?: string;
  /** DONE rows only when finished at or after this instant. */
  doneSince?: Date;
}
export interface TeamTaskCount {
  type: TeamTaskType;
  status: TeamTaskStatus;
  n: number;
  atRisk: number;
}
/** Normalised status → the source's own statuses. */
export type StatusMap = Record<TeamTaskStatus, readonly string[]>;
export const rawOf = (map: StatusMap, statuses: readonly TeamTaskStatus[]): string[] =>
  statuses.flatMap((s) => map[s]);

export interface TeamTaskInput {
  warehouseId: string;
  title: string;
  description?: string | null;
  items?: { label: string; qty?: number | null; done?: boolean }[];
  documents?: string[];
  refNo?: string | null;
  assigneeId?: string | null;
  priority?: TeamTaskPriority;
  dueAt?: string | null;
}
export interface TeamTaskUpdate {
  expectedVersion: number;
  title?: string;
  description?: string | null;
  items?: { label: string; qty?: number | null; done?: boolean }[];
  refNo?: string | null;
  assigneeId?: string | null;
  priority?: TeamTaskPriority;
  dueAt?: string | null;
  status?: 'OPEN' | 'IN_PROGRESS' | 'NEEDS_REVIEW' | 'DONE';
  note?: string | null;
}
