import { describe, it, expect } from 'vitest';
import { normalizeLocationPhone } from './serviceLocationPhone';

describe('normalizeLocationPhone', () => {
  it('stores a North American number as E.164 and leaves other fields alone', () => {
    expect(normalizeLocationPhone({ street: '1 A', contact_name: 'Jo', contact_phone: '(555) 555-0142' }))
      .toEqual({ street: '1 A', contact_name: 'Jo', contact_phone: '+15555550142' });
  });
  it('keeps odd entries as typed, passes null / phone-less locations through', () => {
    expect(normalizeLocationPhone({ contact_phone: 'ext 12' }).contact_phone).toBe('ext 12');
    expect(normalizeLocationPhone(null)).toBeNull();
    const noPhone = { street: '1 A' };
    expect(normalizeLocationPhone(noPhone)).toBe(noPhone);
  });
});
