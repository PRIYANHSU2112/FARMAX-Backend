import { describe, expect, it } from 'vitest';

import { ContentRepository, segmentWhere } from '../../src/features/content/content.repository.js';
import { segmentOf } from '../../src/features/content/content.service.js';

const farm = { territoryCode: 'TS-SRD', productionTypes: ['BROILER'], lat: null, lng: null };

/** Records the query search() sends. */
const repoWithQueryLog = () => {
  const sent: { sql: string; values: unknown[] }[] = [];
  const db = {
    $queryRaw: (strings: TemplateStringsArray, ...values: { sql?: string }[]) => {
      sent.push({
        sql: strings.reduce((s, part, i) => s + part + (values[i]?.sql ?? ''), ''),
        values,
      });
      return Promise.resolve([]);
    },
    contentItem: { findMany: () => Promise.resolve([]) },
  };
  const deps = { db } as unknown as ConstructorParameters<typeof ContentRepository>[0];
  return { repo: new ContentRepository(deps), sent };
};

describe('content targeting', () => {
  it('shows every published item to a reader without a farm', () => {
    expect(segmentOf(null)).toBeNull();
    expect(segmentWhere(null)).toEqual({});
  });

  it('keeps targeting for a reader with a farm', () => {
    expect(segmentWhere(segmentOf(farm))).toEqual({
      AND: [
        { OR: [{ territoryCodes: { isEmpty: true } }, { territoryCodes: { has: 'TS-SRD' } }] },
        {
          OR: [
            { productionTypes: { isEmpty: true } },
            { productionTypes: { hasSome: ['BROILER'] } },
          ],
        },
      ],
    });
  });

  it('a farm with no territory or types still sees untargeted items only', () => {
    expect(segmentWhere({ territoryCode: null, productionTypes: [] })).toEqual({
      AND: [
        { OR: [{ territoryCodes: { isEmpty: true } }] },
        { OR: [{ productionTypes: { isEmpty: true } }] },
      ],
    });
  });

  it('search follows the same rule', async () => {
    const { repo, sent } = repoWithQueryLog();
    await repo.search('litter', null, {}, 0, 10);
    await repo.search('litter', segmentOf(farm), {}, 0, 10);
    expect(sent[0]?.sql).not.toContain('territoryCodes');
    expect(sent[0]?.sql).toContain('PUBLISHED');
    expect(sent[1]?.sql).toContain('territoryCodes');
    expect(sent[1]?.sql).toContain('productionTypes');
  });
});
