import type { Tx } from '@farmx/database';
import type { Prisma } from '@farmx/database/client';

/** `vet_audit_logs` (append-only: the table rejects UPDATE / DELETE). */
export class AuditRepository {
  async insert(tx: Tx, data: Prisma.VetAuditLogUncheckedCreateInput): Promise<void> {
    await tx.vetAuditLog.create({ data });
  }
}
