import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import {
  ExternalServiceError,
  PayloadTooLargeError,
  ServiceUnavailableError,
  ValidationError,
} from '@farmx/common/errors';
import type { Cradle } from '@fastify/awilix';

import {
  type IncomingFile,
  MAX_BYTES,
  type MediaKind,
  type ProcessedMedia,
  type PublicPurpose,
  type UploadedMedia,
} from './media.types.js';
import { signReceipt } from './media.support.js';
import { readHead, resolveAllowedType } from './processing/detect.js';
import { compressImage, imageKeys, makeThumbnail } from './processing/image.js';
import { uuidv7 } from './processing/uuidv7.js';

const megabytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
/** Ad creatives keep their pixel size (placements need up to 2400 px; ads-service checks it). */
const AD_IMAGE_BOX = { width: 2400, height: 2400 };
const AD_RECEIPT_TTL_SECONDS = 3600;

/**
 * Public API of the media feature. `uploadMedia(file, type)`:
 * validate (extension + MIME + magic bytes) → per-kind size limit → compress → upload to
 * Spaces as `<folder>/<uuidv7>.<ext>` (public-read) → public URL.
 */
export class MediaService {
  private readonly deps: Pick<Cradle, 'storage' | 'videoTranscoder' | 'config' | 'logger'>;

  constructor(deps: Pick<Cradle, 'storage' | 'videoTranscoder' | 'config' | 'logger'>) {
    this.deps = deps;
  }

  /** `type` (optional) must match the detected kind; otherwise 422. */
  async uploadMedia(
    file: IncomingFile,
    type?: MediaKind,
    purpose?: { name: PublicPurpose; uploaderId: string },
  ): Promise<UploadedMedia> {
    const allowed = resolveAllowedType({ ...file, head: await readHead(file.path) });
    const secret = this.deps.config.INTERNAL_SERVICE_TOKEN;
    if (purpose !== undefined && secret === undefined)
      throw new ServiceUnavailableError('Ad uploads are not configured');
    if (purpose !== undefined && allowed.kind === 'document')
      throw new ValidationError([
        { path: 'file', message: 'Ad creatives must be an image or an MP4' },
      ]);
    if (type !== undefined && type !== allowed.kind) {
      throw new ValidationError([
        { path: 'querystring.type', message: `The file is a ${allowed.kind}, not a ${type}` },
      ]);
    }
    if (file.size > MAX_BYTES[allowed.kind]) {
      throw new PayloadTooLargeError(
        `${allowed.kind} files must be at most ${megabytes(MAX_BYTES[allowed.kind])}`,
      );
    }

    const sha256 =
      purpose === undefined
        ? undefined
        : createHash('sha256')
            .update(await readFile(file.path))
            .digest('hex');
    const processed =
      purpose !== undefined && allowed.kind === 'image'
        ? await compressImage(file.path, AD_IMAGE_BOX)
        : await this.process(allowed.kind, file.path);
    const folder = this.deps.config.BUCKET_FOLDER_PATH;
    const id = uuidv7();
    const image = allowed.kind === 'image' ? imageKeys(folder, id) : null;
    const key = image?.key ?? `${folder}/${id}.${processed.extension}`;
    const thumb = image === null ? null : await makeThumbnail(processed.body);
    try {
      await Promise.all([
        this.deps.storage.putPublicObject({
          key,
          body: processed.body,
          contentType: processed.contentType,
        }),
        ...(image === null || thumb === null
          ? []
          : [
              this.deps.storage.putPublicObject({
                key: image.thumbKey,
                body: thumb,
                contentType: 'image/webp',
              }),
            ]),
      ]);
    } catch (error) {
      throw new ExternalServiceError('spaces', { cause: error });
    }
    this.deps.logger.info(
      { key, kind: allowed.kind, originalSize: file.size, size: processed.body.length },
      'media uploaded',
    );

    const url = this.deps.storage.publicUrl(key);
    const exp = Math.floor(Date.now() / 1000) + AD_RECEIPT_TTL_SECONDS;
    const receipt =
      purpose === undefined || secret === undefined
        ? undefined
        : signReceipt(
            {
              purpose: purpose.name,
              key,
              url,
              uploaderId: purpose.uploaderId,
              kind: allowed.kind,
              size: processed.body.length,
              width: processed.width,
              height: processed.height,
              durationSeconds: processed.durationSeconds,
              sha256,
              exp,
            },
            secret,
          );
    return {
      url,
      key,
      ...(image === null ? {} : { thumbUrl: this.deps.storage.publicUrl(image.thumbKey) }),
      kind: allowed.kind,
      contentType: processed.contentType,
      size: processed.body.length,
      originalSize: file.size,
      ...(processed.width === undefined ? {} : { width: processed.width }),
      ...(processed.height === undefined ? {} : { height: processed.height }),
      ...(processed.durationSeconds === undefined
        ? {}
        : { durationSeconds: processed.durationSeconds }),
      ...(receipt === undefined
        ? {}
        : { sha256, receipt, receiptExpiresAt: new Date(exp * 1000).toISOString() }),
    };
  }

  private async process(kind: MediaKind, path: string): Promise<ProcessedMedia> {
    if (kind === 'image') return compressImage(path);
    if (kind === 'video') return this.deps.videoTranscoder.transcode(path);
    return { body: await readFile(path), contentType: 'application/pdf', extension: 'pdf' };
  }
}
