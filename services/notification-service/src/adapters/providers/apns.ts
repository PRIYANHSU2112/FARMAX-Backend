import { createPrivateKey, sign } from 'node:crypto';
import { type ClientHttp2Session, connect } from 'node:http2';

import type { Logger } from '@farmx/common/logger';

import type { PushMessage, PushProvider, PushResult, PushToken } from './types.js';

export interface ApnsOptions {
  keyId: string;
  teamId: string;
  /** The .p8 key from Apple, base64 of the PEM. */
  privateKeyBase64: string;
  /** `<bundle id>.voip`. */
  topic: string;
  production: boolean;
  timeoutMs: number;
}

type Outcome =
  { kind: 'sent'; id: string } | { kind: 'invalid' } | { kind: 'retry' | 'failed'; code: string };

/** APNs reasons that mean the token will never work again. */
const DEAD = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic']);
/** Apple wants a provider token refreshed at most every 20 min and at least every 60 min. */
const JWT_TTL_MS = 50 * 60_000;

/**
 * D-81: iOS PushKit VoIP pushes (incoming-call rings only; Apple ends an app that gets a VoIP push
 * and does not report a call). HTTP/2 to APNs with an ES256 provider token; one stream per device.
 * Off unless APNS_ENABLED (there is no iOS app yet, so this path is not proven end to end).
 */
export class ApnsVoipProvider implements PushProvider {
  readonly name = 'apns-voip';
  private readonly key;
  private jwt: { value: string; at: number } | undefined;
  private session: ClientHttp2Session | undefined;

  constructor(
    private readonly opts: ApnsOptions,
    private readonly logger: Logger,
  ) {
    this.key = createPrivateKey(Buffer.from(opts.privateKeyBase64, 'base64').toString('utf8'));
  }

  async send(message: PushMessage): Promise<PushResult> {
    const outcomes = await Promise.all(message.tokens.map((t) => this.sendOne(t, message)));
    const sent = outcomes.filter((o) => o.kind === 'sent');
    const error = outcomes.find(
      (o): o is Extract<Outcome, { code: string }> => o.kind === 'retry' || o.kind === 'failed',
    );
    return {
      sent: sent.length,
      providerMessageId: sent[0]?.id ?? null,
      invalidTokenIds: message.tokens
        .filter((_, i) => outcomes[i]?.kind === 'invalid')
        .map((t) => t.id),
      retryable: outcomes.some((o) => o.kind === 'retry'),
      error: error === undefined ? null : { code: error.code, message: error.code },
    };
  }

  close(): void {
    this.session?.close();
    this.session = undefined;
  }

  /** ES256 provider token (JOSE signature = raw r||s). */
  providerToken(now = Date.now()): string {
    if (this.jwt !== undefined && now - this.jwt.at < JWT_TTL_MS) return this.jwt.value;
    const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const input = `${b64({ alg: 'ES256', kid: this.opts.keyId })}.${b64({
      iss: this.opts.teamId,
      iat: Math.floor(now / 1000),
    })}`;
    const sig = sign('sha256', Buffer.from(input), { key: this.key, dsaEncoding: 'ieee-p1363' });
    this.jwt = { value: `${input}.${sig.toString('base64url')}`, at: now };
    return this.jwt.value;
  }

  private connection(): ClientHttp2Session {
    if (this.session === undefined || this.session.closed || this.session.destroyed) {
      const host = this.opts.production ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
      const session = connect(`https://${host}`);
      session.on('error', (err) => {
        this.logger.warn({ err }, 'APNs connection error');
      });
      session.on('close', () => {
        if (this.session === session) this.session = undefined;
      });
      this.session = session;
    }
    return this.session;
  }

  private sendOne(device: PushToken, message: PushMessage): Promise<Outcome> {
    const ttl = message.urgent?.ttlSeconds ?? 30;
    return new Promise<Outcome>((resolve) => {
      let req;
      try {
        req = this.connection().request({
          ':method': 'POST',
          ':path': `/3/device/${device.token}`,
          authorization: `bearer ${this.providerToken()}`,
          'apns-push-type': 'voip',
          'apns-topic': this.opts.topic,
          'apns-priority': '10',
          'apns-expiration': String(Math.floor(Date.now() / 1000) + ttl),
          ...(message.urgent === undefined
            ? {}
            : { 'apns-collapse-id': message.urgent.collapseKey.slice(0, 64) }),
          'content-type': 'application/json',
        });
      } catch {
        resolve({ kind: 'retry', code: 'NETWORK' });
        return;
      }
      req.setTimeout(this.opts.timeoutMs, () => {
        req.close();
        resolve({ kind: 'retry', code: 'TIMEOUT' });
      });
      let status = 0;
      let id = '';
      let body = '';
      req.on('response', (headers) => {
        status = Number(headers[':status']);
        id = String(headers['apns-id'] ?? '');
      });
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => (body += chunk));
      req.on('error', () => {
        resolve({ kind: 'retry', code: 'NETWORK' });
      });
      req.on('end', () => {
        if (status === 200) {
          resolve({ kind: 'sent', id });
          return;
        }
        let reason = `HTTP_${String(status)}`;
        try {
          reason = (JSON.parse(body) as { reason?: string }).reason ?? reason;
        } catch {
          // not JSON: keep the HTTP status
        }
        if (status === 410 || DEAD.has(reason)) {
          resolve({ kind: 'invalid' });
          return;
        }
        if (reason === 'ExpiredProviderToken') this.jwt = undefined;
        resolve({
          kind: status === 429 || status >= 500 || status === 403 ? 'retry' : 'failed',
          code: reason,
        });
      });
      req.end(JSON.stringify({ ...message.data }));
    });
  }
}
