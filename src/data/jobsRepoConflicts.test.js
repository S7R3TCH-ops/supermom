import { describe, it, expect, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {}, authHeaders: vi.fn() }));
vi.mock('./currentBusiness', () => ({ getCurrentBusinessId: vi.fn() }));

import { findConflicts } from './jobsRepo';
import { OWNER_PERSON_ID } from '../lib/jobOwner';

const mkJob = (id, scheduled_at, extra = {}) => ({
  id,
  scheduled_at,
  duration_est: 60,
  job_status: 'Scheduled',
  deleted_at: null,
  workers: [],
  worker_id: null,
  worker_name: null,
  owner_attending: null,
  ai_context: {},
  ...extra,
});

describe('findConflicts — per-person scheduling', () => {
  const AT_10 = '2026-12-10T10:00:00-05:00';
  const AT_11_30 = '2026-12-10T11:30:00-05:00'; // 30-min gap after a 10:00–11:00 job
  const AT_12_15 = '2026-12-10T12:15:00-05:00'; // 75-min gap after a 10:00–11:00 job

  it('two different people at the same time do not clash', () => {
    const ownerJob = mkJob('owner-1', AT_10);
    const helperAJob = mkJob('helper-a', AT_10, {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      worker_id: 'w1',
      worker_name: 'Helper A',
      owner_attending: false,
    });

    // Helper A booked at same time as owner's job -> no clash
    expect(findConflicts([ownerJob], AT_10, 60, 60, { worker_id: 'w1', owner_attending: false })).toEqual([]);
    // Helper B booked at same time as Helper A's job -> no clash
    expect(findConflicts([helperAJob], AT_10, 60, 60, { worker_id: 'w2', owner_attending: false })).toEqual([]);
    // Unassigned (owner) booked at same time as Helper A's helper-only job -> no clash
    expect(findConflicts([helperAJob], AT_10, 60, 60)).toEqual([]);
  });

  it('same helper booked twice clashes and uses flat 60-min buffer (ignores drive_to)', () => {
    // 90-min drive_to would produce a 105-min buffer for the owner,
    // but helper-only clashes must use the flat 60-min buffer.
    const helperAJob = mkJob('helper-a', AT_10, {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      worker_id: 'w1',
      worker_name: 'Helper A',
      owner_attending: false,
      ai_context: { drive_to: { durationValue: 90 * 60 } },
    });

    // 30-min gap (< 60) -> clashes for Helper A
    const clash = findConflicts([helperAJob], AT_11_30, 60, 60, { worker_id: 'w1', owner_attending: false });
    expect(clash).toHaveLength(1);
    expect(clash[0].id).toBe('helper-a');
    expect(clash[0].conflictOwner).toBe(false);
    expect(clash[0].conflictWorkerNames).toEqual(['Helper A']);
    expect(clash[0].sharedPeople).toEqual(['w1']);

    // 75-min gap (>= 60, even though < 105 drive buffer) -> NO clash for helper-only
    expect(findConflicts([helperAJob], AT_12_15, 60, 60, { worker_id: 'w1', owner_attending: false })).toEqual([]);
  });

  it('owner going too clashes with both the owner other job and the helper other job', () => {
    const ownerJob = mkJob('owner-1', AT_10);
    const helperAJob = mkJob('helper-a', AT_10, {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      worker_id: 'w1',
      worker_name: 'Helper A',
      owner_attending: false,
    });
    const helperBJob = mkJob('helper-b', AT_10, {
      workers: [{ worker_id: 'w2', name: 'Helper B' }],
      worker_id: 'w2',
      worker_name: 'Helper B',
      owner_attending: false,
    });

    const clashes = findConflicts(
      [ownerJob, helperAJob, helperBJob],
      AT_10,
      60,
      60,
      { worker_id: 'w1', owner_attending: true }
    );
    expect(clashes.map(c => c.id)).toEqual(['owner-1', 'helper-a']);
    expect(clashes[0].conflictOwner).toBe(true);
    expect(clashes[0].sharedPeople).toEqual([OWNER_PERSON_ID]);
    expect(clashes[1].conflictOwner).toBe(false);
    expect(clashes[1].conflictWorkerNames).toEqual(['Helper A']);
  });

  it('unassigned job clashes only with jobs the owner attends and honours drive-time buffer', () => {
    const ownerJobWithLongDrive = mkJob('owner-drive', AT_10, {
      ai_context: { drive_to: { durationValue: 90 * 60 } }, // 90 + 15 = 105 min buffer
    });
    const helperOnlyJob = mkJob('helper-only', AT_10, {
      worker_id: 'w1',
      worker_name: 'Helper A',
      owner_attending: false,
    });
    const jointJob = mkJob('joint', AT_10, {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      worker_id: 'w1',
      worker_name: 'Helper A',
      owner_attending: true,
    });

    // At 12:15 (75-min gap): clashes with ownerJobWithLongDrive (75 < 105), NOT with helperOnlyJob or jointJob (75 >= 60)
    const driveClashes = findConflicts([ownerJobWithLongDrive, helperOnlyJob, jointJob], AT_12_15, 60, 60);
    expect(driveClashes.map(c => c.id)).toEqual(['owner-drive']);
    expect(driveClashes[0].conflictOwner).toBe(true);

    // At 10:00: clashes with ownerJobWithLongDrive and jointJob, NOT helperOnlyJob
    const overlapClashes = findConflicts([ownerJobWithLongDrive, helperOnlyJob, jointJob], AT_10, 60, 60);
    expect(overlapClashes.map(c => c.id)).toEqual(['owner-drive', 'joint']);
  });
});
