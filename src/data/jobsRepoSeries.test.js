import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeSupabase } from './fakeSupabase.testutil';

let fake;
let events; // ordered log of what happened: ['workers', jobId] / ['sync', jobId]
vi.mock('../lib/supabase', () => ({
  get supabase() { return fake.supabase; },
  authHeaders: async () => ({}),
}));
vi.mock('./currentBusiness', () => ({ getCurrentBusinessId: async () => 'biz-1' }));
vi.mock('../lib/errorTracking', () => ({ logClientError: vi.fn() }));

const { updateJob, createJob } = await import('./jobsRepo');
const { logClientError } = await import('../lib/errorTracking');

const TPL = 'tpl-1';
const visit = (n, extra = {}) => ({
  id: `j${n}`, business_id: 'biz-1', client_id: 'c1', template_id: TPL, job_status: 'Scheduled',
  scheduled_date: `2026-12-${String(n).padStart(2, '0')}`, scheduled_time: '09:00:00', service_name: 'Clean',
  service_location: null,
  ai_context: { drive_to: { duration: '10 mins' }, drive_to_live: { duration: '9 mins' }, payment_method: 'Cash' },
  ...extra,
});
const A = { street: '1 Oak Ave', city: 'Acton' };

const syncedIds = () => globalThis.fetch.mock.calls.map(([, init]) => JSON.parse(init.body).jobId);

beforeEach(() => {
  events = [];
  globalThis.fetch = vi.fn(async (_url, init) => { events.push(['sync', JSON.parse(init.body).jobId]); return { ok: true, status: 200, json: async () => ({}) }; });
  logClientError.mockClear();
});

describe('updateJob series: service location moves clear the cached drive time (A3)', () => {
  it('strips drive_to + drive_to_live from every visit whose address really changed, edited visit included', async () => {
    fake = createFakeSupabase({
      jobs: [visit(1), visit(2), visit(3, { service_location: A })], // j3 already at A
    });
    await updateJob('j1', { service_location: A, ai_context: { ...visit(1).ai_context } }, 'all');
    const ctx = id => fake.db.jobs.find(j => j.id === id).ai_context;
    expect(ctx('j1')).toEqual({ payment_method: 'Cash' });
    expect(ctx('j2')).toEqual({ payment_method: 'Cash' });
    expect(ctx('j3').drive_to).toEqual({ duration: '10 mins' }); // address unchanged: no paid recompute
    expect(ctx('j3').drive_to_live).toBeDefined();
    expect(fake.db.jobs.find(j => j.id === 'j2').service_location).toEqual(A);
  });

  it('keeps the cache when a price-only edit sends no service_location', async () => {
    fake = createFakeSupabase({ jobs: [visit(1, { service_location: A }), visit(2, { service_location: { street: '9 Elm' } })] });
    await updateJob('j1', { flat_rate: 120, ai_context: { ...visit(1).ai_context } }, 'all');
    expect(fake.db.jobs.every(j => j.ai_context.drive_to && j.ai_context.drive_to_live)).toBe(true);
    expect(fake.db.jobs.find(j => j.id === 'j2').service_location).toEqual({ street: '9 Elm' }); // sibling untouched
  });

  it('a contact-only change keeps the cache (same address)', async () => {
    fake = createFakeSupabase({ jobs: [visit(1, { service_location: A }), visit(2, { service_location: A })] });
    await updateJob('j1', { service_location: { ...A, contact_name: 'Jo' } }, 'all');
    expect(fake.db.jobs.every(j => j.ai_context.drive_to)).toBe(true);
  });
});

describe('updateJob series: Google Calendar sync covers every visit (A6)', () => {
  it('has synced all 12 visits, ordered by date, by the time the save returns', async () => {
    // inserted out of date order on purpose
    const visits = [12, 3, 7, 1, 9, 2, 11, 5, 4, 10, 6, 8].map(n => visit(n, { scheduled_date: `2099-01-${String(n).padStart(2, '0')}` }));
    fake = createFakeSupabase({ jobs: visits });
    await updateJob('j1', { service_name: 'Deep Clean' }, 'all');
    expect(syncedIds()).toEqual(['j1', 'j2', 'j3', 'j4', 'j5', 'j6', 'j7', 'j8', 'j9', 'j10', 'j11', 'j12']);
    expect(new Set(syncedIds()).size).toBe(12);
  });

  it('syncs upcoming visits before old ones that were never wrapped up', async () => {
    fake = createFakeSupabase({ jobs: [
      visit(1, { scheduled_date: '2020-01-01' }), visit(2, { scheduled_date: '2099-01-08' }), visit(3, { scheduled_date: '2099-01-01' }),
    ] });
    await updateJob('j1', { service_name: 'Deep Clean' }, 'all');
    expect(syncedIds()).toEqual(['j3', 'j2', 'j1']);
  });

  it('a failing sync is logged, never an unhandled rejection or a thrown error', async () => {
    fake = createFakeSupabase({ jobs: [1, 2, 3, 4, 5, 6].map(n => visit(n)) });
    globalThis.fetch = vi.fn(async () => { throw new Error('network down'); });
    await expect(updateJob('j1', { service_name: 'X' }, 'all')).resolves.toBeDefined();
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(6));
    await vi.waitFor(() => expect(logClientError).toHaveBeenCalledTimes(6));
  });

  it('series worker changes are saved before any sync runs', async () => {
    fake = createFakeSupabase({ jobs: [1, 2, 3, 4, 5, 6].map(n => visit(n)), workers: [{ id: 'w1', business_id: 'biz-1', name: 'Pat Lee', person_type: 'worker' }] });
    const origFrom = fake.supabase.from;
    fake.supabase.from = (t) => {
      const b = origFrom(t);
      if (t === 'job_workers') {
        const origThen = b.then;
        b.then = (ok, err) => origThen((r) => { events.push(['workers']); return ok ? ok(r) : r; }, err);
      }
      return b;
    };
    await updateJob('j1', { worker_id: 'w1', worker_pay: 20, worker_paid: false }, 'all');
    await vi.waitFor(() => expect(syncedIds()).toHaveLength(6));
    const firstSync = events.findIndex(e => e[0] === 'sync');
    const lastWorkerWrite = events.map(e => e[0]).lastIndexOf('workers');
    expect(lastWorkerWrite).toBeGreaterThan(-1);
    expect(lastWorkerWrite).toBeLessThan(firstSync);
    expect(fake.db.job_workers.map(r => r.job_id).sort()).toEqual(['j1', 'j2', 'j3', 'j4', 'j5', 'j6']);
  });
});

describe('service location contact phone is stored normalized (A13)', () => {
  it('updateJob writes the on-site phone as E.164', async () => {
    fake = createFakeSupabase({ jobs: [visit(1)] });
    await updateJob('j1', { service_location: { street: '1 Oak Ave', contact_name: 'Jo', contact_phone: '(555) 555-0142' } }, 'this');
    expect(fake.db.jobs[0].service_location.contact_phone).toBe('+15555550142');
  });
});

describe('worker changes are saved before the calendar sync runs (Part 2 ordering)', () => {
  const W = [{ id: 'w1', business_id: 'biz-1', name: 'Pat Lee', person_type: 'worker' }];
  const trackWorkerWrites = () => {
    const origFrom = fake.supabase.from;
    fake.supabase.from = (t) => {
      const b = origFrom(t);
      if (t === 'job_workers') {
        const origThen = b.then;
        b.then = (ok, err) => origThen((r) => { events.push(['workers']); return ok ? ok(r) : r; }, err);
      }
      return b;
    };
  };
  const workersBeforeSync = () => {
    const kinds = events.map(e => e[0]);
    expect(kinds).toContain('workers');
    expect(kinds).toContain('sync');
    expect(kinds.lastIndexOf('workers')).toBeLessThan(kinds.indexOf('sync'));
  };

  it('single job update: assign, change and remove each write job_workers first, then sync', async () => {
    fake = createFakeSupabase({ jobs: [visit(1, { template_id: null })], workers: W });
    trackWorkerWrites();
    for (const patch of [{ worker_id: 'w1', worker_pay: 10 }, { worker_id: 'w1', worker_pay: 12 }, { worker_id: null }]) {
      events.length = 0;
      await updateJob('j1', patch, 'this');
      await vi.waitFor(() => expect(events.some(e => e[0] === 'sync')).toBe(true));
      workersBeforeSync();
    }
    expect(fake.db.job_workers).toEqual([]); // removed last
  });

  it('booking a single job with a helper: workers first, then sync', async () => {
    fake = createFakeSupabase({ jobs: [], workers: W, businesses: [{ id: 'biz-1', hst_rate: 0.13, tax_enabled: false }] });
    trackWorkerWrites();
    await createJob({ client_id: 'c1', service_name: 'Clean', scheduled_date: '2026-12-20', scheduled_time: '09:00', worker_id: 'w1', worker_pay: 15 });
    workersBeforeSync();
    expect(fake.db.job_workers).toHaveLength(1);
  });

  it('booking a recurring series with a helper: every visit gets the worker before any sync', async () => {
    fake = createFakeSupabase({ jobs: [], workers: W, job_templates: [] });
    trackWorkerWrites();
    await createJob({ client_id: 'c1', service_name: 'Clean', scheduled_date: '2026-12-20', scheduled_time: '09:00', worker_id: 'w1', ai_context: { recurrence_rule: 'Weekly' } });
    expect(fake.db.job_workers).toHaveLength(12);
    workersBeforeSync();
    expect(syncedIds()).toHaveLength(12);
  });
});
