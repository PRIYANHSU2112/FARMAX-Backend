import { describe, expect, it } from 'vitest';

import {
  allowedFrom,
  canMove,
  defineTransitions,
  transitionsSql,
} from '../../src/adapters/transitions.js';
import { FLOCK_TRANSITIONS, SHED_TRANSITIONS } from '../../src/features/flocks/index.js';
import { ALL_TRANSITIONS } from '../../src/transitions.js';

const DEMO = defineTransitions<'A' | 'B' | 'C'>('demo', [
  { from: 'A', to: 'B' },
  { from: 'C', to: 'B', systemOnly: 'LATE_CAPTURE' },
]);

describe('transition tables', () => {
  it('never hands a system-only edge to an API caller', () => {
    expect(allowedFrom(DEMO, 'B')).toEqual(['A']);
    expect(allowedFrom(DEMO, 'B', 'LATE_CAPTURE')).toEqual(['A', 'C']);
    expect(canMove(DEMO, 'C', 'B')).toBe(false);
    expect(canMove(DEMO, 'C', 'B', 'LATE_CAPTURE')).toBe(true);
  });

  it('keeps terminal statuses terminal', () => {
    for (const to of ['ACTIVE', 'INACTIVE'] as const)
      expect(canMove(SHED_TRANSITIONS, 'ARCHIVED', to)).toBe(false);
    for (const from of ['DEPLETED', 'SOLD', 'CLOSED'] as const)
      expect(FLOCK_TRANSITIONS.edges.some((e) => e.from === from)).toBe(false);
  });

  it('registers every table once and renders the seed SQL', () => {
    const entities = ALL_TRANSITIONS.map((t) => t.entity);
    expect(new Set(entities).size).toBe(entities.length);
    expect(transitionsSql([DEMO])).toBe(
      [
        'INSERT INTO "vet_state_transitions" ("entity", "fromStatus", "toStatus", "systemOnly") VALUES',
        "  ('demo', 'A', 'B', NULL),",
        "  ('demo', 'C', 'B', 'LATE_CAPTURE');",
      ].join('\n'),
    );
  });
});
