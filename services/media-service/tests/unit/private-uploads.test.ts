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

describe('D-67 logistics purposes + evidence hashes', () => {
  it('each logistics purpose has its own folder', () => {
    expect(uploads.prefixOf('driver_document')).toBe('farmx/driver/');
    expect(uploads.prefixOf('logistics_evidence')).toBe('farmx/logistics/');
    expect(uploads.prefixOf('bank_proof')).toBe('farmx/bank-proof/');
    // D-79 vendor-service
    expect(uploads.prefixOf('vendor_document')).toBe('farmx/vendor-docs/');
    expect(uploads.prefixOf('vendor_kyc')).toBe('farmx/vendor-kyc/');
  });

  it('the receipt carries the hash of the received bytes and of the stored object', async () => {
    const { createHash } = await import('node:crypto');
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const stored: Buffer[] = [];
    const svc = new SupportUploads({
      config: {
        BUCKET_FOLDER_PATH: 'farmx',
        INTERNAL_SERVICE_TOKEN: 'x'.repeat(32),
        APP_ENV: 'local',
      },
      logger: { info: () => undefined, warn: () => undefined },
      storage: {
        putPrivateObject: ({ body }: { body: Buffer }) => {
          stored.push(body);
          return Promise.resolve();
        },
      },
    } as unknown as Deps);
    const dir = await mkdtemp(join(tmpdir(), 'pdf-'));
    const path = join(dir, 'puc.pdf');
    const bytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    await writeFile(path, bytes);
    const file = { path, filename: 'puc.pdf', mimetype: 'application/pdf', size: bytes.length };
    const out = await svc.upload(file, 'u1', 'driver_document');
    const hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    expect(out.sha256).toBe(hash(bytes));
    expect(out.storedSha256).toBe(hash(stored[0] ?? Buffer.alloc(0)));
    expect(out.key.startsWith('farmx/driver/')).toBe(true);
    const payload = JSON.parse(
      Buffer.from(out.receipt.split('.')[0] ?? '', 'base64url').toString(),
    ) as {
      sha256: string;
      storedSha256: string;
      purpose: string;
    };
    expect(payload).toMatchObject({
      sha256: out.sha256,
      storedSha256: out.storedSha256,
      purpose: 'driver_document',
    });
  });
});
