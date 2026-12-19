/** The rates a trip is priced with (integer paise). */
export interface Rates {
  rateCardId: string;
  basePerTripPaise: number;
  perKmPaise: number;
  perStopPaise: number;
  perFailedStopPaise: number;
  perTransferDropPaise: number;
  assetLossPaise: number;
  /** D-80 P8: free minutes per stop, then pay per hour (0 = waiting is not paid). */
  waitingFreeMin: number;
  waitingPerHourPaise: number;
}

interface Scope {
  warehouseId: string | null;
  refrigerated: boolean;
  driverType: string | null;
}

/**
 * Most specific card wins: warehouse (4) > refrigerated (2) > driver type (1). A refrigerated card
 * only prices refrigerated vehicles; a card for one driver type only that type. The EXCLUDE
 * constraint keeps one ACTIVE card per scope and date, so scores never tie.
 */
export const pickCard = <T extends Scope>(
  cards: readonly T[],
  trip: { warehouseId: string | null; refrigerated: boolean; driverType: string },
): T | null => {
  let best: { card: T; score: number } | null = null;
  for (const c of cards) {
    if (c.warehouseId !== null && c.warehouseId !== trip.warehouseId) continue;
    if (c.refrigerated && !trip.refrigerated) continue;
    if (c.driverType !== null && c.driverType !== trip.driverType) continue;
    const score =
      (c.warehouseId === null ? 0 : 4) + (c.refrigerated ? 2 : 0) + (c.driverType === null ? 0 : 1);
    if (best === null || score > best.score) best = { card: c, score };
  }
  return best?.card ?? null;
};
