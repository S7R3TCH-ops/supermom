import { describe, it, expect } from 'vitest';
import {
  OWNER_PERSON_ID,
  assignedWorkerIds,
  hasAssignedWorker,
  ownerAttends,
  peopleOnJob,
  sharedPeople,
  sharesPerson,
  ownerAttendingValueForSave,
  countsForOwnerMileage,
} from './jobOwner';

describe('jobOwner — unassigned jobs (owner always attends)', () => {
  it.each([null, undefined, false, true])(
    'ownerAttends is true when nobody is assigned (owner_attending=%j)',
    (ownerAttending) => {
      const job = { id: 'j1', workers: [], owner_attending: ownerAttending };
      expect(hasAssignedWorker(job)).toBe(false);
      expect(ownerAttends(job)).toBe(true);
      expect([...peopleOnJob(job)]).toEqual([OWNER_PERSON_ID]);
    }
  );
});

describe('jobOwner — single helper assigned', () => {
  it('helper-only when owner_attending is false', () => {
    const job = { id: 'j1', workers: [{ worker_id: 'w1', name: 'Helper A' }], owner_attending: false };
    expect(hasAssignedWorker(job)).toBe(true);
    expect(ownerAttends(job)).toBe(false);
    expect([...peopleOnJob(job)]).toEqual(['w1']);
  });

  it('helper-only when owner_attending is null or undefined', () => {
    const jNull = { id: 'j1', worker_id: 'w1', owner_attending: null };
    const jUndef = { id: 'j2', worker_id: 'w1' };
    expect(ownerAttends(jNull)).toBe(false);
    expect(ownerAttends(jUndef)).toBe(false);
    expect([...peopleOnJob(jNull)]).toEqual(['w1']);
    expect([...peopleOnJob(jUndef)]).toEqual(['w1']);
  });

  it('helper + owner when owner_attending is true', () => {
    const job = { id: 'j1', workers: [{ worker_id: 'w1', name: 'Helper A' }], owner_attending: true };
    expect(hasAssignedWorker(job)).toBe(true);
    expect(ownerAttends(job)).toBe(true);
    expect(peopleOnJob(job)).toEqual(new Set(['w1', OWNER_PERSON_ID]));
  });
});

describe('jobOwner — multiple helpers assigned', () => {
  const workers = [{ worker_id: 'w1', name: 'Helper A' }, { worker_id: 'w2', name: 'Helper B' }];

  it('includes all workers and excludes owner when false or null', () => {
    expect(peopleOnJob({ workers, owner_attending: false })).toEqual(new Set(['w1', 'w2']));
    expect(peopleOnJob({ workers, owner_attending: null })).toEqual(new Set(['w1', 'w2']));
  });

  it('includes all workers plus owner when true', () => {
    expect(peopleOnJob({ workers, owner_attending: true })).toEqual(new Set(['w1', 'w2', OWNER_PERSON_ID]));
  });
});

describe('jobOwner — raw DB vs display job shapes', () => {
  it('reads job_workers from a raw DB row', () => {
    const raw = { id: 'j1', job_workers: [{ worker_id: 'w1' }], owner_attending: false };
    expect(assignedWorkerIds(raw)).toEqual(['w1']);
    expect(ownerAttends(raw)).toBe(false);
  });

  it('reads worker_ids array and deduplicates across top-level and raw', () => {
    const display = {
      id: 'j1',
      worker_id: 'w1',
      workers: [{ worker_id: 'w1' }, { worker_id: 'w2' }],
      raw: { worker_ids: ['w2', 'w3'], owner_attending: true },
    };
    expect(assignedWorkerIds(display)).toEqual(['w1', 'w2', 'w3']);
    expect(ownerAttends(display)).toBe(true);
  });

  it('handles minimal display object with worker_name only (no ID)', () => {
    const minimal = { id: 'j1', worker_name: 'Helper A', owner_attending: false };
    expect(hasAssignedWorker(minimal)).toBe(true);
    expect(ownerAttends(minimal)).toBe(false);
    expect(peopleOnJob(minimal)).toEqual(new Set(['name:helper a']));
  });

  it('handles null/undefined defensively', () => {
    expect(hasAssignedWorker(null)).toBe(false);
    expect(ownerAttends(null)).toBe(false);
    expect(peopleOnJob(undefined).size).toBe(0);
    expect(countsForOwnerMileage(null)).toBe(false);
  });
});

describe('jobOwner — sharesPerson & sharedPeople', () => {
  const ownerOnly = { id: 'a', workers: [], owner_attending: null };
  const helperA = { id: 'b', workers: [{ worker_id: 'w1' }], owner_attending: false };
  const helperB = { id: 'c', workers: [{ worker_id: 'w2' }], owner_attending: false };
  const helperAWithOwner = { id: 'd', workers: [{ worker_id: 'w1' }], owner_attending: true };

  it('returns false when jobs have disjoint people', () => {
    expect(sharesPerson(ownerOnly, helperA)).toBe(false);
    expect(sharesPerson(helperA, helperB)).toBe(false);
    expect(sharedPeople(helperA, helperB)).toEqual([]);
  });

  it('detects shared worker, shared owner, or both', () => {
    expect(sharesPerson(helperA, helperAWithOwner)).toBe(true);
    expect(sharedPeople(helperA, helperAWithOwner)).toEqual(['w1']);

    expect(sharesPerson(ownerOnly, helperAWithOwner)).toBe(true);
    expect(sharedPeople(ownerOnly, helperAWithOwner)).toEqual([OWNER_PERSON_ID]);

    expect(sharedPeople(helperAWithOwner, { workers: [{ worker_id: 'w1' }], owner_attending: true }))
      .toEqual(['w1', OWNER_PERSON_ID]);
  });
});

describe('jobOwner — ownerAttendingValueForSave', () => {
  it('writes null when nobody is assigned, regardless of flag', () => {
    expect(ownerAttendingValueForSave(false, false)).toBeNull();
    expect(ownerAttendingValueForSave(false, true)).toBeNull();
  });

  it('writes explicit boolean when someone is assigned', () => {
    expect(ownerAttendingValueForSave(true, false)).toBe(false);
    expect(ownerAttendingValueForSave(true, undefined)).toBe(false);
    expect(ownerAttendingValueForSave(true, true)).toBe(true);
  });
});

describe('jobOwner — countsForOwnerMileage', () => {
  it('returns false ONLY when someone is assigned AND owner_attending === false', () => {
    expect(countsForOwnerMileage({ worker_id: 'w1', owner_attending: false })).toBe(false);
    expect(countsForOwnerMileage({ workers: [{ worker_id: 'w1' }], owner_attending: false })).toBe(false);
  });

  it('returns true for legacy NULL rows with a worker assigned', () => {
    expect(countsForOwnerMileage({ worker_id: 'w1', owner_attending: null })).toBe(true);
    expect(countsForOwnerMileage({ worker_id: 'w1' })).toBe(true);
  });

  it('returns true when owner is going too or nobody is assigned', () => {
    expect(countsForOwnerMileage({ worker_id: 'w1', owner_attending: true })).toBe(true);
    expect(countsForOwnerMileage({ workers: [], owner_attending: false })).toBe(true);
    expect(countsForOwnerMileage({ workers: [], owner_attending: null })).toBe(true);
  });
});
