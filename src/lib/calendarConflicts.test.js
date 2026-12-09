import { describe, it, expect } from 'vitest';
import { findSameDayConflicts } from './calendarConflicts';
import { OWNER_PERSON_ID } from './jobOwner';

const mk = (id, startIso, endIso, extra = {}) => ({
  id,
  start: new Date(startIso),
  end: new Date(endIso),
  status: 'Scheduled',
  isCancelled: false,
  workers: [],
  worker_id: null,
  owner_attending: null,
  raw: { ai_context: {} },
  ...extra,
});

describe('findSameDayConflicts — per-person calendar conflicts', () => {
  it('two different people at the same time do not clash', () => {
    const ownerJob = mk('o1', '2026-12-10T10:00:00-05:00', '2026-12-10T11:00:00-05:00');
    const helperA = mk('h1', '2026-12-10T10:00:00-05:00', '2026-12-10T11:00:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      worker_id: 'w1',
      owner_attending: false,
    });
    const helperB = mk('h2', '2026-12-10T10:00:00-05:00', '2026-12-10T11:00:00-05:00', {
      workers: [{ worker_id: 'w2', name: 'Helper B' }],
      worker_id: 'w2',
      owner_attending: false,
    });

    expect(findSameDayConflicts([ownerJob, helperA, helperB])).toEqual([]);
  });

  it('same helper twice clashes and ignores drive_to buffer (uses flat 60 min)', () => {
    const h1 = mk('h1', '2026-12-10T09:00:00-05:00', '2026-12-10T10:00:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: false,
    });
    const h2Close = mk('h2', '2026-12-10T10:30:00-05:00', '2026-12-10T11:30:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: false,
    });
    const h3FarWithLongDrive = mk('h3', '2026-12-10T12:45:00-05:00', '2026-12-10T13:45:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: false,
      raw: { ai_context: { drive_to: { durationValue: 90 * 60 } } },
    });

    const conflicts = findSameDayConflicts([h1, h2Close, h3FarWithLongDrive]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ a: h1, b: h2Close, minutes: 30, driveMin: 0, personId: 'w1' });
  });

  it('another person job sitting in between does not hide a clash', () => {
    const owner1 = mk('o1', '2026-12-10T09:00:00-05:00', '2026-12-10T10:00:00-05:00');
    const helperMid = mk('h1', '2026-12-10T10:15:00-05:00', '2026-12-10T10:20:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: false,
    });
    const owner2 = mk('o2', '2026-12-10T10:30:00-05:00', '2026-12-10T11:30:00-05:00');

    const conflicts = findSameDayConflicts([owner1, helperMid, owner2]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ a: owner1, b: owner2, minutes: 30, personId: OWNER_PERSON_ID });
  });

  it('owner going too clashes with owner other job and uses drive_to buffer', () => {
    const owner1 = mk('o1', '2026-12-10T09:00:00-05:00', '2026-12-10T10:00:00-05:00');
    const joint = mk('j1', '2026-12-10T11:15:00-05:00', '2026-12-10T12:15:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: true,
      raw: { ai_context: { drive_to: { durationValue: 70 * 60 } } }, // 70 + 15 = 85 min > 75 min gap
    });

    const conflicts = findSameDayConflicts([owner1, joint]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ a: owner1, b: joint, minutes: 75, driveMin: 70, personId: OWNER_PERSON_ID });
  });

  it('ignores cancelled jobs', () => {
    const o1 = mk('o1', '2026-12-10T09:00:00-05:00', '2026-12-10T10:00:00-05:00');
    const o2Cancelled = mk('o2', '2026-12-10T10:15:00-05:00', '2026-12-10T11:15:00-05:00', {
      status: 'Cancelled',
      isCancelled: true,
    });
    expect(findSameDayConflicts([o1, o2Cancelled])).toEqual([]);
  });
});
