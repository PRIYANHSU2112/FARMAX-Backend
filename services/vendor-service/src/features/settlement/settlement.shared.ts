import { NotFoundError } from '@farmx/common/errors';

import { UpstreamRefusal } from '../../adapters/internal-http.js';
import type { VendorFacts, WarehouseClient } from '../../adapters/warehouse-client.js';

export { type ActorRef, actorOf, atVersion, conflict, found, inStatus, pageOf, plain, samePerson, type Plain } from '../../shared/helpers.js';

/** The vendor must exist in the warehouse vendor master (404 otherwise). */
export const assertVendor = async (client: WarehouseClient, vendorId: string): Promise<VendorFacts> => {
  try {
    return await client.vendor(vendorId);
  } catch (err) {
    if (err instanceof UpstreamRefusal && err.status === 404) throw new NotFoundError('Vendor');
    throw err;
  }
};
