import { describe, expect, it } from 'vitest';

import { SupportUploads, privateMaxBytes } from '../../src/features/media/media.support.js';

type Deps = ConstructorParameters<typeof SupportUploads>[0];

const uploads = new SupportUploads({
  config: { BUCKET_FOLDER_PATH: 'farmx' },
  logger: {},
  storage: { signedGetUrl: (key: string) => Promise.resolve(`https://signed/${key}`) },
} as unknown as Deps);

describe('private uploads (support evidence + staff documents)', () => {
  it('keeps each purpose in its own folder', () => {
    expect(uploads.prefixOf('support')).toBe('farmx/support/');
    expect(uploads.prefixOf('staff_document')).toBe('farmx/staff/');
    expect(uploads.prefix).toBe('farmx/support/');
  });

  it('signs only private keys (never public catalogue or other folders)', async () => {
    const urls = await uploads.signRead(
      ['farmx/support/a.pdf', 'farmx/staff/b.pdf', 'farmx/products/c.webp', 'other/staff/d.pdf'],
      300,
    );
    expect(Object.keys(urls)).toEqual(['farmx/support/a.pdf', 'farmx/staff/b.pdf']);
  });
});

describe('D-63 vet_clinical: consultation photos, MP4 video and PDFs', () => {
  it('has its own folder and signed reads', async () => {
    expect(uploads.prefixOf('vet_clinical')).toBe('farmx/vet-clinical/');
    const urls = await uploads.signRead(['farmx/vet-clinical/a.mp4'], 300);
    expect(Object.keys(urls)).toEqual(['farmx/vet-clinical/a.mp4']);
  });

  it('video is allowed up to 50 MB, other files keep their limit', () => {
    expect(privateMaxBytes('vet_clinical', 'video')).toBe(50 * 1024 * 1024);
    expect(privateMaxBytes('vet_clinical', 'image')).toBe(10 * 1024 * 1024);
    expect(privateMaxBytes('support')).toBe(10 * 1024 * 1024);
  });

  it('refuses a video for a purpose that does not take video', async () => {
    const upload = uploads.upload.bind(
      new SupportUploads({
        config: { BUCKET_FOLDER_PATH: 'farmx', INTERNAL_SERVICE_TOKEN: 'x'.repeat(32) },
        logger: { info: () => undefined },
        storage: {},
      } as unknown as Deps),
    );
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'mp4-'));
    const path = join(dir, 'clip.mp4');
    // ftyp box header of an MP4.
    await writeFile(path, Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex'));
    const file = { path, filename: 'clip.mp4', mimetype: 'video/mp4', size: 24 };
    await expect(upload(file as never, 'u1', 'support')).rejects.toThrow(/Validation failed/);
  });
});
