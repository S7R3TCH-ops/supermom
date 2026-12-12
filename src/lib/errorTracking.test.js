import { describe, it, expect, vi } from 'vitest';

vi.mock('./supabase', () => ({ supabase: {} }));
vi.mock('../data/currentBusiness', () => ({ getCurrentBusinessId: async () => null }));

import { isIgnorableRejection } from './errorTracking';

function abort(message) {
  const e = new Error(message);
  e.name = 'AbortError';
  return e;
}

describe('isIgnorableRejection', () => {
  it('ignores the supabase auth lock steal AbortError', () => {
    expect(isIgnorableRejection(abort("Lock broken by another request with the 'steal' option."))).toBe(true);
  });
  it('keeps other AbortErrors', () => {
    expect(isIgnorableRejection(abort('The user aborted a request.'))).toBe(false);
  });
  it('keeps a non-AbortError that mentions Lock broken', () => {
    expect(isIgnorableRejection(new Error('Lock broken'))).toBe(false);
  });
  it('handles null, strings and plain objects', () => {
    expect(isIgnorableRejection(null)).toBe(false);
    expect(isIgnorableRejection('Lock broken')).toBe(false);
    expect(isIgnorableRejection({ name: 'AbortError', message: 'Lock broken by another request' })).toBe(true);
  });
});
