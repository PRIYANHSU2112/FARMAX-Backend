import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  CODE_PATTERN,
  REFERRAL_TRANSITIONS,
  claimFlags,
  codeName,
  maskName,
  newCode,
  parseHashKeys,
  phoneHash,
  shareText,
} from '../../src/features/referrals/referrals.rules.js';
import { adminListSchema } from '../../src/features/referrals/referrals.validation.js';

const repoFile = (rel: string) =>
  readFileSync(
    fileURLToPath(new URL(`../../../../packages/database/${rel}`, import.meta.url)),
    'utf8',
  );

describe('referral codes', () => {
  it('FARMX-<first name>-<digits>, Latin letters only, fallback FARM', () => {
    expect(codeName('Lakshmi Prasad')).toBe('LAKSHMI');
    expect(codeName('  sri-devi k ')).toBe('SRIDEVI');
    expect(codeName('Venkatasubramanian')).toBe('VENKATASUB');
    expect(codeName(null)).toBe('FARM');
    expect(codeName('à°²à°•à±à°·à±à°®à°¿')).toBe('FARM');
  });

  it('3 digits, then 4, then 5 after collisions; always matches the DB CHECK', () => {
    const fixed = (lo: number) => lo;
    expect(newCode('LAKSHMI', 0, fixed)).toBe('FARMX-LAKSHMI-100');
    expect(newCode('LAKSHMI', 2, fixed)).toBe('FARMX-LAKSHMI-1000');
    expect(newCode('LAKSHMI', 4, fixed)).toBe('FARMX-LAKSHMI-10000');
    for (let i = 0; i < 5; i += 1) expect(CODE_PATTERN.test(newCode('ABCDEFGHIJ', i))).toBe(true);
  });

  it('masks names and shares text', () => {
    expect(maskName('Ramesh Kumar Reddy Garu')).toBe('R*** K*** R***');
    expect(maskName('')).toBe('Farmer');
    expect(shareText('Use {code}: {url}', 'FARMX-A-123', 'https://x/r/FARMX-A-123')).toBe(
      'Use FARMX-A-123: https://x/r/FARMX-A-123',
    );
    expect(shareText('Use {code} {url}', 'FARMX-A-123', null)).toBe('Use FARMX-A-123');
  });
});

describe('phone HMAC with key ids', () => {
  const keys = parseHashKeys(`2:${'b'.repeat(64)},1:${'a'.repeat(64)}`);

  it('first key is current; formatting does not change the hash; keys differ', () => {
    expect(keys.map((k) => k.kid)).toEqual([2, 1]);
    const [k2, k1] = keys;
    if (k2 === undefined || k1 === undefined) throw new Error('keys');
    expect(phoneHash(k2.key, '+91 98765 43210')).toBe(phoneHash(k2.key, '919876543210'));
    expect(phoneHash(k2.key, '+919876543210')).not.toBe(phoneHash(k1.key, '+919876543210'));
    expect(phoneHash(k1.key, '+919876543210')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('claim flags', () => {
  it('compares device / GSTIN / PAN hashes', () => {
    const none = { deviceHashes: [], gstins: [], panHashes: [] };
    expect(claimFlags(none, none)).toEqual([]);
    expect(
      claimFlags(
        { deviceHashes: ['d1'], gstins: ['37AAAAA0000A1Z5'], panHashes: ['p'] },
        { deviceHashes: ['d1', 'd2'], gstins: ['37AAAAA0000A1Z5'], panHashes: ['q'] },
      ),
    ).toEqual(['SAME_DEVICE', 'SAME_GSTIN']);
  });
});

describe('DB guards = code', () => {
  it('REFERRAL_TRANSITIONS matches referral_transition_guard', () => {
    const sql = repoFile('prisma/migrations/20261231200300_referrals/migration.sql');
    const body =
      /referral_transition_guard[\s\S]*?NOT IN \(([\s\S]*?)\)\s*THEN/.exec(sql)?.[1] ?? '';
    const db = [...body.matchAll(/'(\w+)>(\w+)'/g)].map((m) => `${m[1]}>${m[2]}`).sort();
    const code = Object.entries(REFERRAL_TRANSITIONS)
      .flatMap(([from, tos]) => tos.map((to) => `${from}>${to}`))
      .sort();
    expect(db).toEqual(code);
  });

  it('D-71 unique keys never include a nullable column', () => {
    for (const file of ['membership.prisma', 'referrals.prisma']) {
      const schema = repoFile(`prisma/schema/wallet/${file}`);
      for (const model of schema.split(/\nmodel /).slice(1)) {
        const optional = new Set(
          [...model.matchAll(/^\s+(\w+)\s+\w+(\[\])?\?/gm)].map((m) => m[1] ?? ''),
        );
        const uniques = [
          ...[...model.matchAll(/^\s+(\w+)\s+[^\n]*@unique/gm)].map((m) => [m[1] ?? '']),
          ...[...model.matchAll(/@@unique\(\[([^\]]+)\]/g)].map((m) =>
            (m[1] ?? '').split(',').map((s) => s.trim()),
          ),
        ];
        for (const cols of uniques)
          for (const c of cols) expect(optional.has(c), `${file}: ${c} is nullable`).toBe(false);
      }
    }
  });
});

describe('admin referrals list query', () => {
  const error = (q: Record<string, string>) =>
    adminListSchema.querystring.validate(q).error?.message ?? null;

  it('range is optional; `to` must be after `from` only when both are given', () => {
    expect(error({})).toBeNull();
    expect(error({ status: 'ON_HOLD' })).toBeNull();
    expect(error({ from: '2026-11-01T00:00:00.000+05:30' })).toBeNull();
    expect(error({ to: '2026-11-30T23:59:59.999+05:30' })).toBeNull();
    expect(error({ from: '2026-11-01', to: '2026-11-30' })).toBeNull();
    expect(error({ from: '2026-11-30', to: '2026-11-01' })).not.toBeNull();
    expect(error({ from: '2026-11-01', to: '2026-11-01' })).not.toBeNull();
    expect(error({ from: 'yesterday' })).not.toBeNull();
  });

  it('keeps the dates as sent (raw strings for the repository)', () => {
    const result = adminListSchema.querystring.validate({ from: '2026-11-01', to: '2026-11-30' });
    expect(result.value).toMatchObject({ from: '2026-11-01', to: '2026-11-30' });
  });
});
