import { describe, expect, it } from 'vitest';

import {
  createAreaSchema,
  deleteAreaSchema,
  updateAreaSchema,
} from '../../src/features/service-areas/service-areas.validation.js';

const area = { stateCode: '37', district: 'Eluru', priority: 'MEDIUM', pins: ['534006'] };

describe('service-area writes: expectedVersion', () => {
  it('create works without it (the admin panel form does not send it)', () => {
    expect(createAreaSchema.body.validate(area).error).toBeUndefined();
    expect(createAreaSchema.body.validate({ ...area, expectedVersion: 2 }).error).toBeUndefined();
  });
  it('edit works without it', () => {
    expect(updateAreaSchema.body.validate({ addPins: ['534006'] }).error).toBeUndefined();
  });
  it('delete still needs it', () => {
    expect(deleteAreaSchema.querystring.validate({}).error?.message).toContain('expectedVersion');
  });
});
