import { createHmac, timingSafeEqual } from 'node:crypto';

import { ValidationError } from '@farmx/common/errors';

/** What media-service signs for an `ad_creative` upload (public file, D-73). */
export interface AdMediaReceipt {
  purpose: 'ad_creative';
  key: string;
  url: string;
  uploaderId: string;
  kind: 'image' | 'video';
  size: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  sha256: string;
  exp: number;
}

/**
 * Checks a media-service receipt (`base64url(json).base64url(hmacSha256(json))`, shared
 * INTERNAL_SERVICE_TOKEN): signature, expiry, purpose and uploader. Anything else → 422 on `path`.
 */
export function verifyAdReceipt(
  receipt: string,
  secret: string | undefined,
  uploaderId: string,
  path: string,
): AdMediaReceipt {
  const bad = (message: string) => new ValidationError([{ path, message }]);
  if (secret === undefined) throw bad('Uploads are not configured');
  const [body, mac] = receipt.split('.');
  if (body === undefined || mac === undefined) throw bad('is not a media receipt');
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    throw bad('is not a media receipt');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Omit<
    AdMediaReceipt,
    'purpose'
  > & { purpose: string };
  if (payload.purpose !== 'ad_creative') throw bad('must come from an ad_creative upload');
  if (payload.exp * 1000 < Date.now()) throw bad('has expired: upload the file again');
  if (payload.uploaderId !== uploaderId) throw bad('was uploaded by someone else');
  return { ...payload, purpose: 'ad_creative' };
}
