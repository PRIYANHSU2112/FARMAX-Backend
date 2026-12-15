import { createHmac, timingSafeEqual } from 'node:crypto';

import { ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VendorConfig } from '../config/index.js';

/** What media-service signs for a private upload (`?purpose=vendor_document | vendor_kyc`). */
interface ReceiptPayload {
  purpose: string;
  key: string;
  uploaderId: string;
  kind: 'image' | 'document';
  mime: string;
  size: number;
  fileName: string | null;
  scanStatus: 'CLEAN' | 'REENCODED' | 'UNSCANNED';
  sha256?: string;
  exp: number;
}

export type VendorPurpose = 'vendor_document' | 'vendor_kyc';

export interface VerifiedFile {
  key: string;
  mime: string;
  size: number;
  fileName: string | null;
  sha256: string | null;
}

const DOC_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const DOC_MAX_BYTES = 10 * 1024 * 1024;

/** `base64url(json).base64url(hmacSha256(json))`, signed by media-service with the shared secret. */
export function verifyReceipt(receipt: string, secret: string): ReceiptPayload | null {
  if (receipt.length > 4000) return null;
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

/** Why a receipt is refused (null = acceptable). `uploaderId` null = anonymous applicant upload. Exported for tests. */
export function receiptProblem(p: ReceiptPayload | null, uploaderId: string | null, purpose: VendorPurpose, nowSec: number, prod: boolean): string | null {
  if (p === null) return 'is not a valid upload receipt';
  if (p.exp < nowSec) return 'has expired; upload the file again';
  if (p.purpose !== purpose || (uploaderId !== null && p.uploaderId !== uploaderId)) return 'was not uploaded by you for this form';
  if (!DOC_MIME.has(p.mime)) return 'must be a JPEG, PNG, WebP image or a PDF';
  if (p.size > DOC_MAX_BYTES) return 'must be at most 10 MB';
  if (p.scanStatus === 'UNSCANNED' && prod) return 'was not virus-scanned';
  return null;
}

/**
 * D-79 private vendor files: receipts verified LOCALLY (HMAC, raw keys / URLs from clients are
 * never accepted); reads go through vendor-service, which streams the object after its own access
 * check, so no storage URL is ever handed to a client (bucket privacy issue).
 */
export class MediaFiles {
  constructor(private readonly deps: { config: VendorConfig; logger: Logger }) {}

  verify(receipt: string, uploaderId: string | null, field: string, purpose: VendorPurpose): VerifiedFile {
    const secret = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (secret === undefined) throw new ServiceUnavailableError('Document uploads are not configured');
    const p = verifyReceipt(receipt, secret);
    const problem = receiptProblem(p, uploaderId, purpose, Math.floor(Date.now() / 1000), this.deps.config.APP_ENV === 'prod');
    if (problem !== null || p === null) throw new ValidationError([{ path: field, message: `File ${problem ?? 'is invalid'}` }]);
    return { key: p.key, mime: p.mime, size: p.size, fileName: p.fileName, sha256: p.sha256 ?? null };
  }

  /** The object's bytes via a 60 s signed URL (the caller already checked access). */
  async read(key: string): Promise<{ body: Buffer; mime: string }> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) throw new ServiceUnavailableError('Document reads are not configured');
    try {
      const res = await fetch(`${config.MEDIA_SERVICE_URL}/internal/media/sign-read`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN },
        body: JSON.stringify({ keys: [key], expiresInSeconds: 60 }),
        signal: AbortSignal.timeout(2_000),
      });
      const url = res.ok ? ((await res.json()) as { data?: { urls?: Record<string, string> } }).data?.urls?.[key] : undefined;
      if (url === undefined) throw new Error(`sign-read ${String(res.status)}`);
      const file = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!file.ok) throw new Error(`storage ${String(file.status)}`);
      return { body: Buffer.from(await file.arrayBuffer()), mime: file.headers.get('content-type') ?? 'application/octet-stream' };
    } catch (err) {
      logger.warn({ err }, 'vendor file read failed');
      throw new ServiceUnavailableError('The file cannot be read right now; try again');
    }
  }

  /** Deletes objects (KYC erasure on a written request). Throws when media-service refuses or is down. */
  async remove(keys: readonly string[]): Promise<void> {
    const { config } = this.deps;
    if (keys.length === 0) return;
    if (config.INTERNAL_SERVICE_TOKEN === undefined) throw new ServiceUnavailableError('File deletes are not configured');
    for (let i = 0; i < keys.length; i += 100) {
      const res = await fetch(`${config.MEDIA_SERVICE_URL}/internal/media/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN },
        body: JSON.stringify({ keys: keys.slice(i, i + 100) }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`media delete ${String(res.status)}`);
    }
  }
}
