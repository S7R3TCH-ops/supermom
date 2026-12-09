import { describe, it, expect } from 'vitest';
import { selectHomeDay } from './homeSelection';

const NOW = new Date('2026-12-10T09:00:00-05:00');

const mkJob = (id, startIso, endIso, extra = {}) => ({
  id,
  start: new Date(startIso),
  end: new Date(endIso),
  status: 'Scheduled',
  payment_status: '',
  workers: [],
  worker_id: null,
  owner_attending: null,
  ai_context: {},
  ...extra,
});

describe('selectHomeDay — owner vs helper-only jobs', () => {
  it('owner-only jobs behave as usual', () => {
    const j1 = mkJob('j1', '2026-12-10T10:00:00-05:00', '2026-12-10T11:00:00-05:00');
    const j2 = mkJob('j2', '2026-12-10T13:00:00-05:00', '2026-12-10T14:00:00-05:00');
    const sel = selectHomeDay([j1, j2], NOW);

    expect(sel.ownerTodayJobs.map(j => j.id)).toEqual(['j1', 'j2']);
    expect(sel.next?.id).toBe('j1');
    expect(sel.comingUpToday.map(j => j.id)).toEqual(['j2']);
    expect(sel.allDone).toBe(false);
    expect(sel.hasOnlyHelperJobsToday).toBe(false);
  });

  it('mix of owner and helper-only jobs: Next-up skips helper-only, puts helper-only in Coming up today', () => {
    const helperEarly = mkJob('h1', '2026-12-10T09:30:00-05:00', '2026-12-10T10:30:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      worker_id: 'w1',
      owner_attending: false,
    });
    const ownerLater = mkJob('o1', '2026-12-10T11:00:00-05:00', '2026-12-10T12:00:00-05:00');
    const sel = selectHomeDay([helperEarly, ownerLater], NOW);

    expect(sel.ownerTodayJobs.map(j => j.id)).toEqual(['o1']);
    expect(sel.next?.id).toBe('o1');
    expect(sel.comingUpToday.map(j => j.id)).toEqual(['h1']);
    expect(sel.allDone).toBe(false);
  });

  it('helper-only jobs ONLY today: Next-up is null, allDone is false, helper jobs appear in Coming up today', () => {
    const h1 = mkJob('h1', '2026-12-10T08:30:00-05:00', '2026-12-10T09:30:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: false,
    });
    const h2 = mkJob('h2', '2026-12-10T14:00:00-05:00', '2026-12-10T15:00:00-05:00', {
      workers: [{ worker_id: 'w2', name: 'Helper B' }],
      owner_attending: null,
    });
    const sel = selectHomeDay([h1, h2], NOW);

    expect(sel.ownerTodayJobs).toEqual([]);
    expect(sel.next).toBeNull();
    expect(sel.allDone).toBe(false);
    expect(sel.hasOnlyHelperJobsToday).toBe(true);
    expect(sel.comingUpToday.map(j => j.id)).toEqual(['h1', 'h2']);
  });

  it('helper + owner (owner_attending: true) counts as owner job in Next-up and ownerTodayJobs', () => {
    const joint = mkJob('j1', '2026-12-10T10:00:00-05:00', '2026-12-10T11:00:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      worker_id: 'w1',
      owner_attending: true,
    });
    const sel = selectHomeDay([joint], NOW);

    expect(sel.ownerTodayJobs.map(j => j.id)).toEqual(['j1']);
    expect(sel.next?.id).toBe('j1');
    expect(sel.comingUpToday).toEqual([]);
  });

  it('flipping a helper job to owner_attending: true brings it into ownerTodayJobs and Next-up', () => {
    const helperOff = mkJob('h1', '2026-12-10T10:00:00-05:00', '2026-12-10T11:00:00-05:00', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: false,
    });
    const before = selectHomeDay([helperOff], NOW);
    expect(before.ownerTodayJobs).toEqual([]);
    expect(before.next).toBeNull();

    const helperOn = { ...helperOff, owner_attending: true };
    const after = selectHomeDay([helperOn], NOW);
    expect(after.ownerTodayJobs.map(j => j.id)).toEqual(['h1']);
    expect(after.next?.id).toBe('h1');
  });
});
