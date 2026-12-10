import { describe, it, expect } from 'vitest';
import { hasAssignedWorker, ownerAttends, peopleOnJob, sharedPeople, ownerAttendingValueForSave, countsForOwnerMileage } from './jobOwner';

const on = (ids, owner_attending) => ({ workers: ids.map(worker_id => ({ worker_id })), owner_attending });

describe('who is on a job', () => {
  it.each([null, undefined, false, true])('nobody assigned is always the owner (owner_attending=%j)', (v) => {
    expect(hasAssignedWorker(on([], v))).toBe(false);
    expect(ownerAttends(on([], v))).toBe(true);
    expect([...peopleOnJob(on([], v))]).toEqual(['owner']);
  });
  it('a row without workers loaded counts as the owner\'s', () => {
    expect(ownerAttends({ owner_attending: null })).toBe(true);
  });
  it.each([null, undefined, false])('helper only unless ticked (owner_attending=%j)', (v) => {
    expect(ownerAttends(on(['w1'], v))).toBe(false);
    expect([...peopleOnJob(on(['w1', 'w2'], v))]).toEqual(['w1', 'w2']);
  });
  it('ticked = both', () => {
    expect([...peopleOnJob(on(['w1'], true))]).toEqual(['w1', 'owner']);
  });
  it('people two jobs share', () => {
    expect(sharedPeople(on([], null), on(['w1'], false))).toEqual([]);
    expect(sharedPeople(on(['w1'], false), on(['w2'], false))).toEqual([]);
    expect(sharedPeople(on(['w1'], false), on(['w1'], true))).toEqual(['w1']);
    expect(sharedPeople(on([], null), on(['w1'], true))).toEqual(['owner']);
  });
});

describe('saving and mileage', () => {
  it('stores yes/no with a helper, NULL without', () => {
    expect([ownerAttendingValueForSave(true, undefined), ownerAttendingValueForSave(true, true), ownerAttendingValueForSave(false, true)]).toEqual([false, true, null]);
  });
  it('mileage skips only an explicit "not going"', () => {
    expect(countsForOwnerMileage(on(['w1'], false))).toBe(false);
    expect([on(['w1'], null), on(['w1'], true), on([], false)].map(countsForOwnerMileage)).toEqual([true, true, true]);
  });
});
