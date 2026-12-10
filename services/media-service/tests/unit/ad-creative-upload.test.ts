import { createHmac } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { MediaService } from '../../src/features/media/media.service.js';

type Deps = ConstructorParameters<typeof MediaService>[0];
const SECRET = 's'.repeat(32);

const service = (secret: string | null = SECRET) =>
  new MediaService({
    config: { BUCKET_FOLDER_PATH: 'farmx', INTERNAL_SERVICE_TOKEN: secret ?? undefined },
    logger: { info: () => undefined },
    storage: {
      putPublicObject: () => Promise.resolve(),
      publicUrl: (key: string) => `https://cdn.test/${key}`,
    },
    videoTranscoder: {},
  } as unknown as Deps);

const png = async (width: number, height: number) => {
  const dir = await mkdtemp(join(tmpdir(), 'ad-'));
  const path = join(dir, 'banner.png');
  const body = await sharp({
    create: { width, height, channels: 3, background: { r: 20, g: 120, b: 40 } },
  })
    .png()
    .toBuffer();
  await writeFile(path, body);
  return { path, filename: 'banner.png', mimetype: 'image/png', size: body.length };
};

describe('D-73 ad_creative uploads', () => {
  it('keeps 2400 px (not the 1920 catalogue cap) and signs a receipt ads-service can verify', async () => {
    const out = await service().uploadMedia(await png(2400, 600), undefined, {
      name: 'ad_creative',
      uploaderId: 'vendor-1',
    });
    expect([out.width, out.height]).toEqual([2400, 600]);
    const [body = '', mac = ''] = (out.receipt ?? '').split('.');
    expect(createHmac('sha256', SECRET).update(body).digest('base64url')).toBe(mac);
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<
      string,
      unknown
    >;
    expect(payload).toMatchObject({
      purpose: 'ad_creative',
      uploaderId: 'vendor-1',
      kind: 'image',
      width: 2400,
      height: 600,
      url: out.url,
      size: out.size,
    });
    expect(payload.sha256).toBe(out.sha256);
  });

  it('a catalogue upload still fits 1920 and has no receipt; no token → 503', async () => {
    const out = await service().uploadMedia(await png(2400, 600));
    expect(out.width).toBe(1920);
    expect(out.receipt).toBeUndefined();
    await expect(
      service(null).uploadMedia(await png(10, 10), undefined, {
        name: 'ad_creative',
        uploaderId: 'v',
      }),
    ).rejects.toThrow(/not configured/);
  });
});
