import { describe, expect, it } from 'vitest';
import { matchBox } from '../../src/features/custody/custody.service.js';

type Boxes = Parameters<typeof matchBox>[0];
const boxes = [
  { label: 'SHP-2612-0005-1', shipperTag: 'TAG-01' },
  { label: 'SHP-2612-0005-10', shipperTag: null },
] as unknown as Boxes;

describe('matchBox', () => {
  it('accepts the printed label, which pads the box number', () => {
    expect(matchBox(boxes, 'SHP-2612-0005-01')?.label).toBe('SHP-2612-0005-1');
    expect(matchBox(boxes, 'shp-2612-0005/01')?.label).toBe('SHP-2612-0005-1');
    expect(matchBox(boxes, 'SHP-2612-0005-10')?.label).toBe('SHP-2612-0005-10');
  });
  it('still accepts the short label and the shipper tag, and nothing else', () => {
    expect(matchBox(boxes, 'SHP-2612-0005-1')?.label).toBe('SHP-2612-0005-1');
    expect(matchBox(boxes, 'tag-01')?.label).toBe('SHP-2612-0005-1');
    expect(matchBox(boxes, 'SHP-2612-0005')).toBeUndefined();
    expect(matchBox(boxes, 'SHP-2612-0005-02')).toBeUndefined();
  });
});
