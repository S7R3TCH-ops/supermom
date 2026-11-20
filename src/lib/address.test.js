import { describe, it, expect } from 'vitest';
import { streetLine } from './address';

describe('streetLine', () => {
  it('returns the street alone without a unit', () => {
    expect(streetLine('123 Main St', '')).toBe('123 Main St');
    expect(streetLine('123 Main St', null)).toBe('123 Main St');
  });
  it('joins a short unit with a dash', () => {
    expect(streetLine('123 Main St', '4')).toBe('4-123 Main St');
    expect(streetLine('123 Main St', ' 2B ')).toBe('2B-123 Main St');
  });
  it('joins longer unit text with a comma', () => {
    expect(streetLine('123 Main St', 'Suite 200')).toBe('Suite 200, 123 Main St');
  });
  it('handles a missing street', () => {
    expect(streetLine('', '4')).toBe('4');
    expect(streetLine(null, null)).toBe('');
  });
});
