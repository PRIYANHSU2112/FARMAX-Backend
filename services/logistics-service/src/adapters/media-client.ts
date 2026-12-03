import { createHmac, timingSafeEqual } from 'node:crypto';

import { ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { LogisticsConfig } from '../config/index.js';

/** What media-service signs for a private upload (`?purpose=driver_document` …). */
interface ReceiptPayload {
  purpose: string;
  key: string;
  uploaderId: string;
  kind: 'image' | 'document';
  mime: string;
  size: number;
  fileName: string | null;
  scanStatus: 'CLEAN' | 'REENCODED' | 'UNSCANNED';
  /** sha256 of the bytes media-service received / of the stored object (D-67). */
  sha256?: string;
  storedSha256?: string;
  exp: number;
}

/** Private upload purposes logistics-service accepts. */
export type MediaPurpose = 'driver_document' | 'logistics_evidence' | 'bank_proof';

export interface VerifiedFile {
  key: string;
  mime: string;
  size: number;
  fileName: string | null;
  sha256: string | null;
  storedSha256: string | null;
}

const DOC_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_BYTES = 10 * 1024 * 1024;

/** `base64url(json).base64url(hmacSha256(json))`, signed by media-service with the shared secret. */
export function verifyReceipt(receipt: string, secret: string): ReceiptPayload | null {
  if (receipt.length > 2048) return null;
  const dot = receipt.indexOf('.');
  if (dot <= 0) return null;
  const body = receipt.slice(0, dot);
  const sig = Buffer.from(receipt.slice(dot + 1), 'base64url');
  const expected = createHmac('sha256', secret).update(body).digest();
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ReceiptPayload;
  } catch {
    return null;
  }
}

/** Why an upload receipt is refused (null = acceptable). Exported for unit tests. */
export function receiptProblem(
  p: ReceiptPayload | null,
  uploaderId: string,
  nowSec: number,
  prod: boolean,
  purpose: MediaPurpose,
  imageOnly: boolean,
): string | null {
  if (p === null) return 'is not a valid upload receipt';
  if (p.exp < nowSec) return 'has expired; upload the file again';
  if (p.purpose !== purpose || p.uploaderId !== uploaderId)
    return 'was not uploaded by you for this purpose';
  if (imageOnly ? !IMAGE_MIME.has(p.mime) : !DOC_MIME.has(p.mime))
    return imageOnly
      ? 'must be a JPEG, PNG or WebP image'
      : 'must be a JPEG, PNG, WebP image or a PDF';
  if (p.size > MAX_BYTES) return 'must be at most 10 MB';
  if (p.scanStatus === 'UNSCANNED' && prod) return 'was not virus-scanned';
  return null;
}

/**
 * media-service for driver documents, photos and evidence (D-67): receipts are verified LOCALLY
 * (HMAC, no network; raw keys / URLs from clients are never accepted); files are read only through
 * 5-minute signed URLs and deleted through `/internal/media/delete`.
 */
export class MediaClient {
  constructor(private readonly deps: { config: LogisticsConfig; logger: Logger }) {}

  verify(
    receipt: string,
    uploaderId: string,
    field: string,
    purpose: MediaPurpose,
    imageOnly = false,
  ): VerifiedFile {
    const secret = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (secret === undefined) throw new ServiceUnavailableError('Uploads are not configured');
    const p = verifyReceipt(receipt, secret);
    const problem = receiptProblem(
      p,
      uploaderId,
      Math.floor(Date.now() / 1000),
      this.deps.config.APP_ENV === 'prod',
      purpose,
      imageOnly,
    );
    if (problem !== null || p === null)
      throw new ValidationError([{ path: field, message: `File ${problem ?? 'is invalid'}` }]);
    return {
      key: p.key,
      mime: p.mime,
      size: p.size,
      fileName: p.fileName,
      sha256: p.sha256 ?? null,
      storedSha256: p.storedSha256 ?? null,
    };
  }

  /** Short-lived signed GET URLs (the caller already checked access). Empty on failure. */
  async signRead(keys: readonly string[]): Promise<Record<string, string>> {
    if (keys.length === 0) return {};
    try {
      const body = await this.post<{ urls?: Record<string, string> }>('/internal/media/sign-read', {
        keys,
        expiresInSeconds: 300,
      });
      return body?.urls ?? {};
    } catch (err) {
      this.deps.logger.warn({ err }, 'media-service sign-read failed');
      return {};
    }
  }

  /** Deletes private files (idempotent). Throws on failure so an event handler retries. */
  async remove(keys: readonly string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 100)
      await this.post('/internal/media/delete', { keys: keys.slice(i, i + 100) });
  }

  private async post<T>(path: string, body: unknown): Promise<T | undefined> {
    const { config } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined)
      throw new ServiceUnavailableError('Uploads are not configured');
    const res = await fetch(`${config.MEDIA_SERVICE_URL}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) throw new ServiceUnavailableError(`media-service ${path} answered ${res.status}`);
    return ((await res.json()) as { data?: T }).data;
  }
}
