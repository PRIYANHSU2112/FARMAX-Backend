import { createHmac, randomBytes, randomInt } from 'node:crypto';

import agoraToken from 'agora-token';

import type { VetConfig } from '../config/index.js';
import { sameSignature } from './jcs.js';

/** What a participant needs to join the channel. Media is encrypted with the session's own key. */
export interface RtcJoin {
  appId: string;
  channel: string;
  uid: number;
  token: string;
  expiresAt: string;
  encryption: { mode: 'AES_256_GCM2'; key: string; salt: string };
}

export interface RtcProvider {
  readonly name: 'mock' | 'agora';
  readonly appId: string;
  /** A publisher token for one channel + one uid. */
  token(channel: string, uid: number, ttlSeconds: number): string;
}

/** Agora AccessToken2 (official builder). The App Certificate never leaves the server. */
class AgoraRtc implements RtcProvider {
  readonly name = 'agora' as const;

  constructor(
    readonly appId: string,
    private readonly certificate: string,
  ) {}

  token(channel: string, uid: number, ttlSeconds: number): string {
    return agoraToken.RtcTokenBuilder.buildTokenWithUid(
      this.appId,
      this.certificate,
      channel,
      uid,
      agoraToken.RtcRole.PUBLISHER,
      ttlSeconds,
      ttlSeconds,
    );
  }
}

/** Dev / test: a readable fake token (no media). Refused in prod by config. */
class MockRtc implements RtcProvider {
  readonly name = 'mock' as const;
  readonly appId = 'mock';

  token(channel: string, uid: number, ttlSeconds: number): string {
    return `mock.${channel}.${String(uid)}.${String(ttlSeconds)}`;
  }
}

export const createRtc = (config: Readonly<VetConfig>): RtcProvider | null => {
  if (config.RTC_PROVIDER === 'mock') return new MockRtc();
  if (config.RTC_PROVIDER === 'agora' && config.AGORA_APP_ID && config.AGORA_APP_CERTIFICATE)
    return new AgoraRtc(config.AGORA_APP_ID, config.AGORA_APP_CERTIFICATE);
  return null;
};

/** 32 random hex characters: a channel name nobody can guess. */
export const newChannel = (): string => randomBytes(16).toString('hex');

/** A random Agora uid in 1..2^31-1 (the DB keeps it unique within the session). */
export const newUid = (): number => randomInt(1, 2 ** 31 - 1);

const DEV_MEDIA_SECRET = 'dev-only-rtc-media-secret-not-for-prod-0000';

/**
 * The session's media key (64 hex = 32 bytes) and KDF salt (32 bytes, base64), derived from
 * RTC_MEDIA_SECRET so nothing is stored; both participants get the same pair over HTTPS.
 */
export const mediaKeys = (secret: string | undefined, sessionId: string) => {
  const mac = (label: string) =>
    createHmac('sha256', secret ?? DEV_MEDIA_SECRET)
      .update(`${label}|${sessionId}`)
      .digest();
  return {
    mode: 'AES_256_GCM2' as const,
    key: mac('key').toString('hex'),
    salt: mac('salt').toString('base64'),
  };
};

/** Agora NCS `Agora-Signature-V2`: hex HMAC-SHA256 of the raw body (constant-time compare). */
export const verifyAgoraSignature = (
  secret: string | undefined,
  raw: Buffer,
  signature: string | undefined,
): boolean =>
  secret !== undefined &&
  sameSignature(createHmac('sha256', secret).update(raw).digest('hex'), signature);
