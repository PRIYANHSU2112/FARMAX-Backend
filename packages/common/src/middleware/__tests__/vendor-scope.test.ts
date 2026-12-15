import { describe, expect, it } from 'vitest';

import { ForbiddenError, ValidationError } from '../../errors/index.js';
import { resolveVendorScope } from '../vendor-scope.js';

const A = '0190a000-0000-7000-8000-00000000000a';
const B = '0190a000-0000-7000-8000-00000000000b';

describe('resolveVendorScope', () => {
  it('picks the only vendor holding the permission', () => {
    expect(resolveVendorScope({ [A]: ['p.view'], [B]: ['other'] }, 'p.view', undefined)).toBe(A);
  });
  it('needs the header when several vendors hold it', () => {
    expect(() => resolveVendorScope({ [A]: ['p'], [B]: ['p'] }, 'p', undefined)).toThrow(
      ValidationError,
    );
    expect(resolveVendorScope({ [A]: ['p'], [B]: ['p'] }, 'p', B)).toBe(B);
  });
  it('refuses a header naming a vendor without the permission, and no grant at all', () => {
    expect(() => resolveVendorScope({ [A]: ['p'], [B]: ['x'] }, 'p', B)).toThrow(ForbiddenError);
    expect(() => resolveVendorScope({}, 'p', undefined)).toThrow(ForbiddenError);
  });
});
