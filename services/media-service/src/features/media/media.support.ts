import { createHash, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  ExternalServiceError,
  PayloadTooLargeError,
  ServiceUnavailableError,
  ValidationError,
} from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import { scanWithClamd } from '../../adapters/clamav.js';
import type { IncomingFile } from './media.types.js';
import { GATE_DOCUMENT_MAX_BYTES } from './media.types.js';
import { readHead, resolveAllowedType } from './processing/detect.js';
import { compressImage } from './processing/image.js';
import { uuidv7 } from './processing/uuidv7.js';

/** Support evidence: images and PDFs only, ≤ 10 MB, private, receipt valid 1 h. */
const SUPPORT_MAX_BYTES = 10 * 1024 * 1024;
const RECEIPT_TTL_SECONDS = 3600;

export type ScanStatus = 'CLEAN' | 'REENCODED' | 'UNSCANNED';

/**
 * Private upload purposes: support = ticket evidence; staff_document = warehouse staff ID /
 * address proof and photo (D-56, verified by warehouse-service); vet_document = vet registration /
 * degree certificates and freelance-application files (D-63, vet-service); vet_clinical = photos,
 * MP4 video and PDFs a farmer shares with a vet for a consultation (D-63 phase 3; the only private
 * purpose that accepts video); driver_document = driver / vehicle compliance documents,
 * logistics_evidence = delivery and pickup evidence photos, bank_proof = a driver's passbook /
 * cancelled cheque, deleted once the bank account is verified (D-67, logistics-service);
 * vendor_document = vendor tax invoices, agreements, licences and dispatch papers, vendor_kyc =
 * onboarding KYC files (D-79, vendor-service; kept indefinitely, read only by signed URL). Each has
 * its own folder.
 */
export const PRIVATE_PURPOSES = [
  'support',
  'staff_document',
  'wms_document',
  'wms_evidence',
  'gate_document',
  'vet_document',
  'vet_clinical',
  'driver_document',
  'logistics_evidence',
  'bank_proof',
  'vendor_document',
  'vendor_kyc',
] as const;
export type PrivatePurpose = (typeof PRIVATE_PURPOSES)[number];
const FOLDER: Record<PrivatePurpose, string> = {
  support: 'support',
  staff_document: 'staff',
  wms_document: 'wms',
  wms_evidence: 'wms-evidence',
  gate_document: 'gate',
  vet_document: 'vet',
  vet_clinical: 'vet-clinical',
  driver_document: 'driver',
  logistics_evidence: 'logistics',
  bank_proof: 'bank-proof',
  vendor_document: 'vendor-docs',
  vendor_kyc: 'vendor-kyc',
};

/** Private purposes that accept MP4 video (stored as uploaded; transcoding is Future). */
const VIDEO_PURPOSES: ReadonlySet<PrivatePurpose> = new Set(['vet_clinical']);
const PRIVATE_VIDEO_MAX_BYTES = 50 * 1024 * 1024;

/** Size limit of one private purpose (gate scans may be large TIFF / multi-page PDF). */
export const privateMaxBytes = (purpose: PrivatePurpose, kind?: string): number =>
  kind === 'video'
    ? PRIVATE_VIDEO_MAX_BYTES
    : purpose === 'gate_document'
      ? GATE_DOCUMENT_MAX_BYTES
      : SUPPORT_MAX_BYTES;

export interface SupportUpload {
  key: string;
  kind: 'image' | 'document' | 'video';
  contentType: string;
  size: number;
  /** Images only. */
  width?: number;
  height?: number;
  fileName: string | null;
  scanStatus: ScanStatus;
  /** sha256 hex of the bytes RECEIVED (before re-encoding): the app compares it with its own hash. */
  sha256: string;
  /** sha256 hex of the stored object (differs from sha256 when the image was re-encoded). */
  storedSha256: string;
  /** Signed proof for support-service (who uploaded what, scanned how). Opaque to the app. */
  receipt: string;
  receiptExpiresAt: string;
}

/** `base64url(json).base64url(hmacSha256(json))` — verified by support-service with the same secret. */
export const signReceipt = (payload: object, secret: string): string => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
};

/**
 * Private uploads for support tickets. Never public: stored under `<folder>/support/`, read only
 * through 5-minute signed URLs that support-service requests after checking ticket access.
 * Images are re-encoded (strips embedded payloads); PDFs are scanned by clamd (prod: required).
 */
export class SupportUploads {
  constructor(private readonly deps: Pick<Cradle, 'storage' | 'config' | 'logger'>) {}

  /** Folder of one purpose. */
  prefixOf(purpose: PrivatePurpose): string {
    return `${this.deps.config.BUCKET_FOLDER_PATH}/${FOLDER[purpose]}/`;
  }

  /** Support evidence folder (kept for existing callers). */
  get prefix(): string {
    return this.prefixOf('support');
  }

  private isPrivate(key: string): boolean {
    return PRIVATE_PURPOSES.some((p) => key.startsWith(this.prefixOf(p)));
  }

  async upload(
    file: IncomingFile,
    uploaderId: string,
    purpose: PrivatePurpose = 'support',
  ): Promise<SupportUpload> {
    const secret = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (secret === undefined)
      throw new ServiceUnavailableError('Support uploads are not configured');
    const allowed = resolveAllowedType({ ...file, head: await readHead(file.path) }, purpose);
    const videoOk = allowed.kind === 'video' && VIDEO_PURPOSES.has(purpose);
    if (allowed.kind !== 'image' && allowed.kind !== 'document' && !videoOk)
      throw new ValidationError([
        {
          path: 'file',
          message: VIDEO_PURPOSES.has(purpose)
            ? 'Files must be a photo, an MP4 video or a PDF'
            : 'Support evidence must be a photo or a PDF',
        },
      ]);
    const maxBytes = privateMaxBytes(purpose, allowed.kind);
    if (file.size > maxBytes)
      throw new PayloadTooLargeError(
        `Files must be at most ${String(maxBytes / (1024 * 1024))} MB`,
      );

    // Hash of the exact bytes received (D-67 evidence: the driver app hashes what it uploads).
    const sha256 = createHash('sha256')
      .update(await readFile(file.path))
      .digest('hex');
    let body: Buffer;
    let contentType: string;
    let extension: string;
    let scanStatus: ScanStatus;
    let dimensions: { width?: number; height?: number } = {};
    if (allowed.kind === 'image') {
      const image = await compressImage(file.path);
      ({ body, contentType, extension } = image);
      if (image.width !== undefined && image.height !== undefined)
        dimensions = { width: image.width, height: image.height };
      scanStatus = 'REENCODED';
    } else if (allowed.kind === 'video') {
      body = await readFile(file.path);
      contentType = 'video/mp4';
      extension = 'mp4';
      scanStatus = 'UNSCANNED';
    } else {
      body = await readFile(file.path);
      contentType = 'application/pdf';
      extension = 'pdf';
      scanStatus = await this.scan(body);
    }

    const storedSha256 = createHash('sha256').update(body).digest('hex');
    const key = `${this.prefixOf(purpose)}${uuidv7()}.${extension}`;
    try {
      await this.deps.storage.putPrivateObject({ key, body, contentType });
    } catch (error) {
      throw new ExternalServiceError('spaces', { cause: error });
    }
    const exp = Math.floor(Date.now() / 1000) + RECEIPT_TTL_SECONDS;
    const fileName = file.filename.slice(0, 160);
    const receipt = signReceipt(
      {
        purpose,
        key,
        uploaderId,
        kind: allowed.kind,
        mime: contentType,
        size: body.length,
        fileName,
        scanStatus,
        sha256,
        storedSha256,
        exp,
      },
      secret,
    );
    this.deps.logger.info(
      { key, kind: allowed.kind, size: body.length, scanStatus },
      'support evidence uploaded',
    );
    return {
      key,
      kind: allowed.kind,
      contentType,
      size: body.length,
      ...dimensions,
      fileName,
      scanStatus,
      sha256,
      storedSha256,
      receipt,
      receiptExpiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  /** Signed GET URLs for support keys only (callers outside this prefix get nothing). */
  async signRead(
    keys: readonly string[],
    expiresInSeconds: number,
  ): Promise<Record<string, string>> {
    const own = keys.filter((k) => this.isPrivate(k));
    const urls = await Promise.all(
      own.map((k) => this.deps.storage.signedGetUrl(k, expiresInSeconds)),
    );
    return Object.fromEntries(own.map((k, i) => [k, urls[i] ?? '']));
  }

  async remove(keys: readonly string[]): Promise<number> {
    const own = keys.filter((k) => this.isPrivate(k));
    if (own.length > 0) await this.deps.storage.deleteObjects(own);
    return own.length;
  }

  private async scan(body: Buffer): Promise<ScanStatus> {
    const { CLAMAV_HOST, CLAMAV_PORT, APP_ENV } = this.deps.config;
    if (CLAMAV_HOST === undefined) {
      if (APP_ENV === 'prod')
        throw new ServiceUnavailableError('PDF scanning is not available; send a photo instead');
      this.deps.logger.warn('CLAMAV_HOST not set: support PDF stored UNSCANNED (dev only)');
      return 'UNSCANNED';
    }
    let verdict: { clean: boolean; signature: string | null };
    try {
      verdict = await scanWithClamd(body, CLAMAV_HOST, CLAMAV_PORT);
    } catch (error) {
      throw new ServiceUnavailableError('The virus scanner is unavailable; try again', {
        cause: error,
      });
    }
    if (!verdict.clean) {
      this.deps.logger.warn({ signature: verdict.signature }, 'infected support upload refused');
      throw new ValidationError([{ path: 'file', message: 'The file failed the virus scan' }]);
    }
    return 'CLEAN';
  }
}
