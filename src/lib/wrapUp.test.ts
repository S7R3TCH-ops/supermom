import { describe, it, expect } from 'vitest';
import { isWrapUpDue } from './wrapUp';
import { toDisplayClient } from '../data/selectors';

// All dates are Toronto (EST, UTC-5, in November). `now` is always injected.
const NOW = new Date('2026-11-16T15:00:00Z'); // Mon Nov 16, 10:00 Toronto

function job(over: Record<string, unknown> = {}) {
  return {
    id: 'j',
    job_status: 'Scheduled',
    scheduled_date: '2026-11-10',
    scheduled_time: '09:00',
    scheduled_at: '2026-11-10T09:00:00-05:00',
    duration_est: 120,
    service_name: 'Clean',
    ...over,
  };
}

describe('isWrapUpDue', () => {
  it('true for a Scheduled timed job whose end has passed', () => {
    expect(isWrapUpDue(job(), NOW)).toBe(true);
  });

  it('false for a Scheduled job in the future', () => {
    expect(isWrapUpDue(job({ scheduled_date: '2026-11-20', scheduled_at: '2026-11-20T09:00:00-05:00' }), NOW)).toBe(false);
  });

  it('false for an in-progress job (started, not yet ended)', () => {
    // 09:00-11:00 Toronto, now is 10:00
    expect(isWrapUpDue(job({ scheduled_date: '2026-11-16', scheduled_at: '2026-11-16T09:00:00-05:00' }), NOW)).toBe(false);
  });

  it('false just before the end, true just after', () => {
    // ends 11:00 Toronto = 16:00Z
    const j = job({ scheduled_date: '2026-11-16', scheduled_at: '2026-11-16T09:00:00-05:00' });
    expect(isWrapUpDue(j, new Date('2026-11-16T15:59:00Z'))).toBe(false);
    expect(isWrapUpDue(j, new Date('2026-11-16T16:01:00Z'))).toBe(true);
  });

  it('false for Completed / Cancelled jobs regardless of date', () => {
    expect(isWrapUpDue(job({ job_status: 'Completed' }), NOW)).toBe(false);
    expect(isWrapUpDue(job({ job_status: 'Cancelled' }), NOW)).toBe(false);
  });

  it('date-only job: not due the same day, due the next day (Toronto)', () => {
    const d = job({ scheduled_time: null, scheduled_date: '2026-11-15', scheduled_at: '2026-11-15T00:00:00-05:00', duration_est: null });
    // 21:00 Nov 15 Toronto (02:00Z Nov 16): day is not over in Toronto even though UTC says Nov 16
    expect(isWrapUpDue(d, new Date('2026-11-16T02:00:00Z'))).toBe(false);
    // 00:30 Nov 16 Toronto
    expect(isWrapUpDue(d, new Date('2026-11-16T05:30:00Z'))).toBe(true);
  });

  it('works on a display job (status + raw)', () => {
    const j = job();
    expect(isWrapUpDue({ status: 'Scheduled', scheduled_at: j.scheduled_at, duration_est: 120, raw: j }, NOW)).toBe(true);
  });

  it('defensive on null/undefined', () => {
    expect(isWrapUpDue(null, NOW)).toBe(false);
    expect(isWrapUpDue(undefined, NOW)).toBe(false);
  });
});

describe('toDisplayClient: next vs needs wrap-up', () => {
  const client = { id: 'c1', first_name: 'Kelly' } as any;
  const past = job({ id: 'past' });
  const future = job({ id: 'fut', scheduled_date: '2026-11-20', scheduled_at: '2026-11-20T09:00:00-05:00' });
  const later = job({ id: 'later', scheduled_date: '2026-11-27', scheduled_at: '2026-11-27T09:00:00-05:00' });
  const done = job({ id: 'done', job_status: 'Completed', payment_status: 'Paid' });

  it('past Scheduled job is not "next" and is listed as needs wrap-up', () => {
    const d = toDisplayClient(client, [past] as any, {}, {}, NOW)!;
    expect(d.next).toBe('—');
    expect(d.upcoming).toEqual([]);
    expect(d.needsWrapUp.map(j => j.id)).toEqual(['past']);
    expect(d.needsWrapUp[0].date).toBe('Nov 10');
  });

  it('client whose only job is stale keeps its service label (not "No jobs yet")', () => {
    const d = toDisplayClient(client, [{ ...past, service_name: 'Cleaning' }] as any, {}, {}, NOW)!;
    expect(d.service).toBe('Cleaning');
  });

  it('future Scheduled job is still next', () => {
    const d = toDisplayClient(client, [future] as any, {}, {}, NOW)!;
    expect(d.next).toBe('Nov 20');
    expect(d.upcoming.map(j => j.id)).toEqual(['fut']);
    expect(d.needsWrapUp).toEqual([]);
  });

  it('Completed job is unchanged (history only)', () => {
    const d = toDisplayClient(client, [done] as any, {}, {}, NOW)!;
    expect(d.next).toBe('—');
    expect(d.last).toBe('Nov 10');
    expect(d.history.map(j => j.id)).toEqual(['done']);
    expect(d.upcoming).toEqual([]);
    expect(d.needsWrapUp).toEqual([]);
  });

  it('mixed list: stale job no longer hides the real soonest next appointment', () => {
    const d = toDisplayClient(client, [later, past, done, future] as any, {}, {}, NOW)!;
    expect(d.next).toBe('Nov 20');
    expect(d.upcoming.map(j => j.id)).toEqual(['later', 'fut']); // newest-first, as before
    expect(d.needsWrapUp.map(j => j.id)).toEqual(['past']);
    expect(d.history.map(j => j.id)).toEqual(['done']);
  });

  it('multiple stale jobs are listed oldest first', () => {
    const older = job({ id: 'older', scheduled_date: '2026-11-03', scheduled_at: '2026-11-03T09:00:00-05:00' });
    const d = toDisplayClient(client, [past, older] as any, {}, {}, NOW)!;
    expect(d.needsWrapUp.map(j => j.id)).toEqual(['older', 'past']);
  });
});
