import type { VetConfig } from '../config/index.js';
import { hmacJson, sameSignature } from './jcs.js';

/** A masked bridge: the vendor rings the vet, then the farmer; both see only the virtual number. */
export interface BridgeRequest {
  callSessionId: string;
  vetPhone: string;
  farmerPhone: string;
  virtualNumber: string;
  maxSec: number;
}

/** Vendor-neutral webhook event (an adapter maps its vendor's payload to this shape). */
export interface TelephonyEvent {
  callId: string;
  event: 'RINGING' | 'ANSWERED' | 'COMPLETED' | 'NO_ANSWER' | 'BUSY' | 'FAILED';
  occurredAt: string;
  /** COMPLETED only: connected seconds. */
  durationSec?: number;
  reason?: string;
}

export interface TelephonyProvider {
  readonly name: 'MOCK';
  /** Called OUTSIDE any DB transaction. Recording is always off. */
  bridge(req: BridgeRequest): Promise<{ providerCallId: string }>;
  /** Webhook signature check (constant time). */
  verify(event: unknown, signature: string | undefined): boolean;
}

/**
 * Dev / test vendor: "connects" at once (the call id is derived from the session) and signs its
 * webhooks with TELEPHONY_WEBHOOK_SECRET over the canonical JSON body. Refused in prod by config.
 */
export class MockTelephony implements TelephonyProvider {
  readonly name = 'MOCK' as const;

  constructor(private readonly secret: string | undefined) {}

  bridge(req: BridgeRequest): Promise<{ providerCallId: string }> {
    return Promise.resolve({ providerCallId: `mock_${req.callSessionId.replaceAll('-', '')}` });
  }

  verify(event: unknown, signature: string | undefined): boolean {
    if (this.secret === undefined) return false;
    return sameSignature(hmacJson(this.secret, event), signature);
  }

  /** Test / dev helper: the signature the mock vendor would send. */
  sign(event: unknown): string {
    if (this.secret === undefined) throw new Error('TELEPHONY_WEBHOOK_SECRET is not set');
    return hmacJson(this.secret, event);
  }
}

/** none → null (VOICE unavailable); mock → the dev vendor. Prod config only allows none. */
export const createTelephony = (config: Readonly<VetConfig>): TelephonyProvider | null =>
  config.TELEPHONY_PROVIDER === 'mock' ? new MockTelephony(config.TELEPHONY_WEBHOOK_SECRET) : null;
