import { describe, expect, it } from 'vitest';

import {
  type Pool,
  type PoolVet,
  cardOf,
  decodeCursor,
  encodeCursor,
  matches,
  rankedCards,
  scoreOf,
} from '../../src/features/directory/directory.rules.js';
import { resolveSettings } from '../../src/features/settings/settings.registry.js';

const vet = (over: Partial<PoolVet> = {}): PoolVet => ({
  id: 'v1',
  kind: 'FREELANCE',
  nodeId: null,
  name: 'Dr. K. Srinivas',
  photoUrl: null,
  degrees: ['BVSc'],
  title: null,
  specialities: ['LAYERS'],
  languages: ['EN'],
  territoryCodes: ['WG'],
  modes: ['VOICE', 'CHAT'],
  registrationNo: '4471',
  council: 'APSVC',
  registrationValidTill: '2028-03-31',
  fee: '299.00',
  ratingSum: 0,
  ratingCount: 0,
  consultCount: 0,
  version: 1,
  ...over,
});

const OPTIONS = {
  SPECIALITY: [
    {
      code: 'LAYERS',
      label: 'Layers',
      active: true,
      sortOrder: 0,
      meta: { productionTypes: ['LAYER'] },
    },
    {
      code: 'BROILER_HEALTH',
      label: 'Broiler Health',
      active: true,
      sortOrder: 0,
      meta: { productionTypes: ['BROILER'] },
    },
  ],
  LANGUAGE: [{ code: 'EN', label: 'English', active: true, sortOrder: 0, meta: {} }],
  DISEASE_TAG: [],
  REVIEW_TAG: [],
};

const pool = (vets: PoolVet[]): Pool => ({
  loadedAt: '2026-11-29T00:00:00.000Z',
  vets,
  rules: {},
  timeOff: {},
  holidays: [],
  options: OPTIONS,
  settings: resolveSettings([]),
});

const FARM = { territoryCode: 'WG', productionTypes: ['LAYER'] };
const NOW = new Date('2026-11-29T14:30:00.000Z');

describe('directory filters and ranking', () => {
  it('filters by language, speciality, the farm territory chip, mode and name', () => {
    expect(matches(vet(), { language: 'EN', speciality: 'LAYERS', territory: 'FARM' }, FARM)).toBe(
      true,
    );
    expect(matches(vet(), { territory: 'FARM' }, { ...FARM, territoryCode: 'KR' })).toBe(false);
    expect(matches(vet(), { territory: 'FARM' }, { ...FARM, territoryCode: null })).toBe(false);
    expect(matches(vet(), { mode: 'VIDEO' }, FARM)).toBe(false);
    expect(matches(vet(), { q: 'srini' }, FARM)).toBe(true);
  });

  it('ranks the farm territory + matching speciality + online above a far, unrelated vet', () => {
    const near = vet({ id: 'a' });
    const far = vet({
      id: 'b',
      territoryCodes: ['KR'],
      specialities: ['BROILER_HEALTH'],
      ratingSum: 50,
      ratingCount: 10,
    });
    expect(scoreOf(near, FARM, OPTIONS, new Set(['a']))).toBe(90);
    expect(scoreOf(far, FARM, OPTIONS, null)).toBe(20);
    expect(rankedCards(pool([far, near]), FARM, {}, null, NOW).map((r) => r.card.vetId)).toEqual([
      'a',
      'b',
    ]);
  });

  it('builds the card: Top Rated badge from the settings thresholds, chip labels, slot flags', () => {
    const top = vet({ ratingSum: 480, ratingCount: 100, consultCount: 150 });
    const card = cardOf(pool([top]), top, new Set(), NOW, {
      start: '2026-11-29T15:00:00.000Z',
      end: '2026-11-29T15:30:00.000Z',
      time: '20:30',
      modes: ['VOICE'],
      available: true,
    });
    expect(card.badge).toBe('TOP_RATED');
    expect(card.rating).toBe(4.8);
    expect(card.specialities).toEqual([{ code: 'LAYERS', label: 'Layers' }]);
    expect(card.online).toBe(false);
    expect(card.nextSlot).toEqual({
      start: '2026-11-29T15:00:00.000Z',
      time: '20:30',
      isToday: true,
    });
    expect(card.verifiedUntilYear).toBe(2028);
    expect(cardOf(pool([vet()]), vet(), null, NOW, null)).toMatchObject({
      badge: null,
      online: null,
      nextSlot: null,
    });
  });

  it('round-trips the keyset cursor and rejects garbage', () => {
    expect(decodeCursor(encodeCursor(90.5, 'v1'))).toEqual([90.5, 'v1']);
    expect(decodeCursor('not-a-cursor')).toBeNull();
  });
});
