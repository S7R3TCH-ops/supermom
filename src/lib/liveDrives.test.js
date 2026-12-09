import { describe, it, expect } from 'vitest';
import { freshLiveDrives, addressSnapshot, anyAddressChanged } from './liveDrives';

const job = (id, address) => ({ id, address });

describe('freshLiveDrives', () => {
  const drives = { a: { duration: '10 mins', durationValue: 600, address: '1 Oak Ave' }, b: { duration: '5 mins', durationValue: 300, address: '2 Elm St' } };
  it('keeps entries whose job address is unchanged', () => {
    expect(Object.keys(freshLiveDrives(drives, [job('a', '1 Oak Ave'), job('b', '2 Elm St')]))).toEqual(['a', 'b']);
  });
  it('drops the entry for a job whose address changed; ignores jobs with no entry', () => {
    expect(Object.keys(freshLiveDrives(drives, [job('a', '9 New Rd'), job('b', '2 Elm St'), job('c', 'x')]))).toEqual(['b']);
  });
  it('tolerates empty input', () => {
    expect(freshLiveDrives(undefined, undefined)).toEqual({});
  });
});

describe('anyAddressChanged (one refetch per real change)', () => {
  it('false when nothing moved, a job appeared, or a job left', () => {
    const snap = addressSnapshot([job('a', '1 Oak Ave'), job('b', '2 Elm St')]);
    expect(anyAddressChanged(snap, [job('a', '1 Oak Ave'), job('b', '2 Elm St')])).toBe(false);
    expect(anyAddressChanged(snap, [job('a', '1 Oak Ave'), job('b', '2 Elm St'), job('c', '3 Pine')])).toBe(false);
    expect(anyAddressChanged(snap, [job('a', '1 Oak Ave')])).toBe(false);
  });
  it('true when a known job moved, including to/from no address', () => {
    const snap = addressSnapshot([job('a', '1 Oak Ave'), job('b', '')]);
    expect(anyAddressChanged(snap, [job('a', '9 New Rd'), job('b', '')])).toBe(true);
    expect(anyAddressChanged(snap, [job('a', '1 Oak Ave'), job('b', '4 Fir')])).toBe(true);
  });
  it('after the snapshot is refreshed the same address no longer counts as a change', () => {
    const moved = [job('a', '9 New Rd')];
    expect(anyAddressChanged(addressSnapshot([job('a', '1 Oak Ave')]), moved)).toBe(true);
    expect(anyAddressChanged(addressSnapshot(moved), moved)).toBe(false);
  });
});
