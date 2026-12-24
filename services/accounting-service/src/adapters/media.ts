import { createHmac, timingSafeEqual } from 'node:crypto';

import { ServiceUnavailableError, ValidationError } from '@farmx/common/errors';
import type { Logger } from '@farmx/common/logger';
import { INTERNAL_TOKEN_HEADER } from '@farmx/common/middleware';

import type { AccountingConfig } from '../config/index.js';

/** What media-service signs for a private upload. */
interface ReceiptPayload {
  purpose: string;
  key: string;
  uploaderId: string;
  mime: string;
  size: number;
  fileName: string | null;
  scanStatus: 'CLEAN' | 'REENCODED' | 'UNSCANNED';
  exp: number;
}

/** bank_proof = a transfer; vendor_document = the scan of a bill. */
export type MediaPurpose = 'bank_proof' | 'vendor_document';

export interface StoredFile {
  key: string;
  mime: string;
  size: number;
  fileName: string | null;
}

/** A file as the panel gets it: never a storage link. */
export interface FileContent {
  fileName: string;
  mime: string;
  base64: string;
}

const MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const MAX_BYTES = 10 * 1024 * 1024;

/** `base64url(json).base64url(hmacSha256(json))`, signed by media-service with the shared secret. */
const readReceipt = (receipt: string, secret: string): ReceiptPayload | null => {
  const [body = '', signature = ''] = receipt.split('.');
  const sig = Buffer.from(signature, 'base64url');
  const expected = createHmac('sha256', secret).update(body).digest();
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ReceiptPayload;
  } catch {
    return null;
  }
};

const problemOf = (
  p: ReceiptPayload | null,
  uploaderId: string,
  purpose: MediaPurpose,
  prod: boolean,
): string | null => {
  if (p === null) return 'is not a valid upload';
  if (p.exp < Date.now() / 1000) return 'has expired; upload the file again';
  if (p.purpose !== purpose || p.uploaderId !== uploaderId)
    return 'was not uploaded by you for this form';
  if (!MIME.has(p.mime)) return 'must be a JPEG, PNG, WebP image or a PDF';
  if (p.size > MAX_BYTES) return 'must be at most 10 MB';
  if (p.scanStatus === 'UNSCANNED' && prod) return 'was not virus-scanned';
  return null;
};

/** Private files of bills and payments (same rules as vendor-service: a raw key or URL is never accepted). */
export class MediaFiles {
  constructor(private readonly deps: { config: AccountingConfig; logger: Logger }) {}

  verify(receipt: string, uploaderId: string, field: string, purpose: MediaPurpose): StoredFile {
    const { config } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined)
      throw new ServiceUnavailableError('Uploads are not configured');
    const p = readReceipt(receipt, config.INTERNAL_SERVICE_TOKEN);
    const problem = problemOf(p, uploaderId, purpose, config.APP_ENV === 'prod');
    if (problem !== null || p === null)
      throw new ValidationError([{ path: field, message: `The file ${problem ?? 'is invalid'}` }]);
    return { key: p.key, mime: p.mime, size: p.size, fileName: p.fileName };
  }

  /** The file itself, through a 60-second link nobody else sees (the caller checked access). */
  async read(file: StoredFile): Promise<FileContent> {
    const { config, logger } = this.deps;
    if (config.INTERNAL_SERVICE_TOKEN === undefined)
      throw new ServiceUnavailableError('Uploads are not configured');
    try {
      const signed = await fetch(`${config.MEDIA_SERVICE_URL}/internal/media/sign-read`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_TOKEN_HEADER]: config.INTERNAL_SERVICE_TOKEN,
        },
        body: JSON.stringify({ keys: [file.key], expiresInSeconds: 60 }),
        signal: AbortSignal.timeout(3_000),
      });
      const body = (await signed.json()) as { data?: { urls?: Record<string, string> } };
      const url = body.data?.urls?.[file.key];
      if (url === undefined) throw new Error(`sign-read answered ${String(signed.status)}`);
      const content = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!content.ok) throw new Error(`storage answered ${String(content.status)}`);
      return {
        fileName: file.fileName ?? 'file',
        mime: file.mime,
        base64: Buffer.from(await content.arrayBuffer()).toString('base64'),
      };
    } catch (err) {
      logger.warn({ err }, 'accounting file read failed');
      throw new ServiceUnavailableError('The file cannot be read right now; try again');
    }
  }
}
