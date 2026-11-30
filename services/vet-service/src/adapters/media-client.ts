import { createHmac, timingSafeEqual } from 'node:crypto';

import { ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { VetConfig } from '../config/index.js';

/** What media-service signs for a private upload (`?purpose=vet_document | vet_clinical`). */
interface ReceiptPayload {
  purpose: string;
  key: string;
  uploaderId: string;
  kind: 'image' | 'document' | 'video';
  mime: string;
  size: number;
  fileName: string | null;
  scanStatus: 'CLEAN' | 'REENCODED' | 'UNSCANNED';
  exp: number;
}

export type VetMediaPurpose = 'vet_document' | 'vet_clinical';

export interface VerifiedFile {
  key: string;
  kind: 'image' | 'document' | 'video';
  mime: string;
  size: number;
  fileName: string | null;
}

const DOC_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const DOC_MAX_BYTES = 10 * 1024 * 1024;
const VIDEO_MAX_BYTES = 50 * 1024 * 1024;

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

/**
 * Why a receipt is refused (null = acceptable). vet_document: photo / PDF ≤ 10 MB; vet_clinical
 * (consultation evidence) also takes MP4 video ≤ 50 MB. Exported for unit tests.
 */
export function receiptProblem(
  p: ReceiptPayload | null,
  uploaderId: string,
  nowSec: number,
  prod: boolean,
  purpose: VetMediaPurpose = 'vet_document',
): string | null {
  if (p === null) return 'is not a valid upload receipt';
  if (p.exp < nowSec) return 'has expired; upload the file again';
  if (p.purpose !== purpose || p.uploaderId !== uploaderId)
    return purpose === 'vet_document'
      ? 'was not uploaded by you as a vet document'
      : 'was not uploaded by you for a vet consultation';
  const video = purpose === 'vet_clinical' && p.mime === 'video/mp4';
  if (!DOC_MIME.has(p.mime) && !video)
    return purpose === 'vet_clinical'
      ? 'must be a JPEG, PNG, WebP image, an MP4 video or a PDF'
      : 'must be a JPEG, PNG, WebP image or a PDF';
  if (p.size > (video ? VIDEO_MAX_BYTES : DOC_MAX_BYTES))
    return video ? 'must be at most 50 MB' : 'must be at most 10 MB';
  if (video) return null; // video is stored as uploaded (not scanned; transcoding is Future)
  if (p.scanStatus === 'UNSCANNED' && prod) return 'was not virus-scanned';
  return null;
}

/**
 * media-service for vet certificates / application files and consultation evidence (D-63): receipts are verified
 * LOCALLY (HMAC, no network; raw keys / URLs from clients are never accepted) and files are read
 * only through 5-minute signed URLs.
 */
export class MediaClient {
  constructor(private readonly deps: { config: Readonly<VetConfig>; logger: Logger }) {}

  verify(
    receipt: string,
    uploaderId: string,
    field: string,
    purpose: VetMediaPurpose = 'vet_document',
  ): VerifiedFile {
    const secret = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (secret === undefined)
      throw new ServiceUnavailableError('Document uploads are not configured');
    const payload = verifyReceipt(receipt, secret);
    const problem = receiptProblem(
      payload,
      uploaderId,
      Math.floor(Date.now() / 1000),
      this.deps.config.APP_ENV === 'prod',
      purpose,
    );
    if (problem !== null || payload === null)
      throw new ValidationError([{ path: field, message: `File ${problem ?? 'is invalid'}` }]);
    return {
      key: payload.key,
      kind: payload.kind,
      mime: payload.mime,
      size: payload.size,
      fileName: payload.fileName,
    };
  }

  /** Short-lived signed GET URLs (the caller already checked access). Empty on failure. */
  async signRead(keys: readonly string[]): Promise<Record<string, string>> {
    const { config, logger } = this.deps;
    if (keys.length === 0 || config.INTERNAL_SERVICE_TOKEN === undefined) return {};
    try {
      const res = await fetch(`${config.MEDIA_SERVICE_URL}/internal/media/sign-read`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN,
        },
        body: JSON.stringify({ keys, expiresInSeconds: 300 }),
        signal: AbortSignal.timeout(2_000),
      });
      if (!res.ok) return {};
      const body = (await res.json()) as { data?: { urls?: Record<string, string> } };
      return body.data?.urls ?? {};
    } catch (err) {
      logger.warn({ err }, 'media-service sign-read failed');
      return {};
    }
  }
}
