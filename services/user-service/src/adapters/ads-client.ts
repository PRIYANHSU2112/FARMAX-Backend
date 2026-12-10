import type { UserConfig } from '../config/index.js';
import { getJson } from './http.js';

/** One served ad (ads-service `ServedAd`, passed through unchanged). */
export interface ServedAd {
  bookingId: string;
  serveToken: string;
  [field: string]: unknown;
}

/** ads-service CUSTOMER route, called with the caller's own bearer token (D-73). */
export class AdsClient {
  constructor(private readonly deps: { config: UserConfig }) {}

  /** P1 home hero ads matched to the caller's farm (empty when none). */
  async homeHero(bearer: string, timeoutMs: number): Promise<ServedAd[]> {
    const body = await getJson<{ data?: ServedAd[] }>(
      `${this.deps.config.ADS_SERVICE_URL}/ads/serve?placement=P1_HOME_HERO`,
      { bearer, timeoutMs },
    );
    return body.data ?? [];
  }
}
