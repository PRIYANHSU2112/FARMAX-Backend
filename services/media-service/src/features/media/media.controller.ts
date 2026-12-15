import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  BadRequestError,
  PayloadTooLargeError,
  UnsupportedMediaTypeError,
  isAppError,
} from '@farmx/common/errors';
import { ok } from '@farmx/common/response';
import type { Cradle } from '@fastify/awilix';
import type { MultipartFile } from '@fastify/multipart';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { applicantOf } from '../../middleware/applicant-ticket.js';
import { type PrivatePurpose, privateMaxBytes } from './media.support.js';
import { MAX_BYTES, type MediaKind, PARSER_MAX_BYTES, type PublicPurpose } from './media.types.js';
import { typeForExtension } from './processing/detect.js';

const megabytes = (bytes: number) => `${Math.round(bytes / (1024 * 1024))} MB`;
const isFileTooLarge = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'FST_REQ_FILE_TOO_LARGE';

/** Counts bytes and aborts the stream as soon as the per-kind limit is passed. */
const byteLimit = (limit: number, kind: MediaKind, onBytes: (n: number) => void) => {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      onBytes(total);
      if (total > limit)
        callback(new PayloadTooLargeError(`${kind} files must be at most ${megabytes(limit)}`));
      else callback(null, chunk);
    },
  });
};

/**
 * HTTP only: receives one multipart file, streams it to a private temp file (never into memory),
 * hands it to `mediaService.uploadMedia`, and always deletes the temp file.
 */
export class MediaController {
  private readonly mediaService: Cradle['mediaService'];
  private readonly supportUploads: Cradle['supportUploads'];

  constructor({ mediaService, supportUploads }: Pick<Cradle, 'mediaService' | 'supportUploads'>) {
    this.mediaService = mediaService;
    this.supportUploads = supportUploads;
  }

  async upload(
    request: FastifyRequest<{
      Querystring: { type?: MediaKind; purpose?: PrivatePurpose | PublicPurpose };
    }>,
    reply: FastifyReply,
  ) {
    if (!request.isMultipart()) {
      throw new UnsupportedMediaTypeError('Send multipart/form-data with one "file" field');
    }
    let part: MultipartFile | undefined;
    try {
      part = await request.file({
        limits: { fileSize: PARSER_MAX_BYTES, files: 1, fields: 5, parts: 6 },
      });
    } catch (error) {
      throw isAppError(error)
        ? error
        : new BadRequestError('Malformed multipart body', { cause: error });
    }
    if (part === undefined) throw new BadRequestError('No file: send one "file" field');

    const file = part;
    if (file.fieldname !== 'file') {
      file.file.resume();
      throw new BadRequestError('The file field must be named "file"');
    }
    let allowedKind: MediaKind;
    try {
      allowedKind = typeForExtension(
        file.filename,
        request.query.purpose === 'ad_creative' ? undefined : request.query.purpose,
      ).kind;
    } catch (error) {
      file.file.resume();
      throw error;
    }

    // Private purposes have their own limit (gate documents: 25 MB scans).
    const limit =
      request.query.purpose === 'gate_document'
        ? privateMaxBytes('gate_document')
        : MAX_BYTES[allowedKind];
    const tempPath = join(tmpdir(), `farmx-upload-${randomUUID()}`);
    let size = 0;
    try {
      await pipeline(
        file.file,
        byteLimit(limit, allowedKind, (n) => {
          size = n;
        }),
        createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }),
      );
      if (file.file.truncated) {
        throw new PayloadTooLargeError(`${allowedKind} files must be at most ${megabytes(limit)}`);
      }
      if (size === 0) throw new BadRequestError('The file is empty');

      const incoming = { path: tempPath, filename: file.filename, mimetype: file.mimetype, size };
      const purpose = request.query.purpose;
      const uploaded =
        purpose === 'ad_creative'
          ? await this.mediaService.uploadMedia(incoming, request.query.type, {
              name: purpose,
              uploaderId: request.user?.id ?? '',
            })
          : purpose !== undefined
            ? await this.supportUploads.upload(
                incoming,
                request.user?.id ?? applicantOf(request) ?? '',
                purpose,
              )
            : await this.mediaService.uploadMedia(incoming, request.query.type);
      return await reply.code(201).send(ok(uploaded));
    } catch (error) {
      if (isFileTooLarge(error)) {
        throw new PayloadTooLargeError(`${allowedKind} files must be at most ${megabytes(limit)}`);
      }
      throw error;
    } finally {
      await rm(tempPath, { force: true });
    }
  }
}
