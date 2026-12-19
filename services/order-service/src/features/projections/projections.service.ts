import type { Cradle } from '@fastify/awilix';

import type { FarmFacts, VariantFacts, WarehouseFacts } from './projections.types.js';

/** Public read API of the projections (other features inject `projectionsService`). */
export class ProjectionsService {
  private readonly repo: Cradle['projectionsRepository'];

  constructor({ projectionsRepository }: Pick<Cradle, 'projectionsRepository'>) {
    this.repo = projectionsRepository;
  }

  variants(ids: readonly string[]): Promise<VariantFacts[]> {
    return ids.length === 0 ? Promise.resolve([]) : this.repo.variants(ids);
  }

  farm(farmId: string): Promise<FarmFacts | null> {
    return this.repo.farm(farmId);
  }

  liquidity(sold: readonly string[]) {
    return this.repo.liquidity(sold);
  }

  /** D-76 #14: variants with a known listing time. */
  listed() {
    return this.repo.listed();
  }

  farmLabels(farmIds: readonly string[]) {
    return farmIds.length === 0 ? Promise.resolve([]) : this.repo.farmLabels(farmIds);
  }

  /** D-80: every projected warehouse (small table; the delivery fee filters ACTIVE). */
  warehouses(): Promise<WarehouseFacts[]> {
    return this.repo.warehouses();
  }
}
