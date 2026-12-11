import type { Tx } from '@farmx/database';
import type { Cradle } from '@fastify/awilix';

import type { Actor, AuditEntry, HistoryItem } from './audit.types.js';

/** Every change writes one row IN the same transaction as the change (D-22). */
export class AuditService {
  constructor(private readonly deps: Pick<Cradle, 'auditRepository'>) {}

  record(tx: Tx, actor: Actor, entry: AuditEntry): Promise<void> {
    return this.deps.auditRepository.insert(tx, actor, entry);
  }

  async history(targetId: string): Promise<HistoryItem[]> {
    return this.deps.auditRepository.history(targetId);
  }

  exists(tx: Tx, targetId: string, action: string): Promise<boolean> {
    return this.deps.auditRepository.exists(tx, targetId, action);
  }
}
