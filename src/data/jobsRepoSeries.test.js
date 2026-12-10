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

describe('updateJob series: only what changed reaches the other visits', () => {
  const biz = { id: 'biz-1', hst_rate: 13, tax_enabled: false, hourly_rate: 60 };
  const money = { pricing_type: 'Flat', flat_rate: 100, estimated_hours: 2, additional_costs_json: [], tax_enabled: false, subtotal: 100, hst_amount: 0, total_amount: 100, payment_status: '' };
  const W = ['w1', 'w2'].map(id => ({ id, business_id: 'biz-1', name: id, person_type: 'worker' }));
  const jw = (job_id, worker_id, extra = {}) => ({ id: `jw-${job_id}`, business_id: 'biz-1', job_id, worker_id, pay: 40, paid: false, paid_at: null, ...extra });
  const job = id => fake.db.jobs.find(j => j.id === id);
  const helper = id => fake.db.job_workers.find(r => r.job_id === id);

  it('a time change leaves every visit\'s rate, costs, note and helper alone', async () => {
    fake = createFakeSupabase({
      jobs: [visit(1, money), visit(2, { ...money, flat_rate: 150, total_amount: 175, additional_costs_json: [{ amount: 25, description: 'Dump fee' }], job_notes: 'Bring ladder' })],
      workers: W, job_workers: [jw('j1', 'w1'), jw('j2', 'w2', { paid: true, paid_at: 'x' })], businesses: [biz], job_templates: [{ id: TPL, business_id: 'biz-1', flat_rate: 100 }],
    });
    await updateJob('j1', { scheduled_time: '11:00' }, 'all');
    expect(job('j2')).toMatchObject({ scheduled_time: '11:00:00', flat_rate: 150, total_amount: 175, job_notes: 'Bring ladder' });
    expect(job('j2').additional_costs_json).toHaveLength(1);
    expect(helper('j2')).toMatchObject({ worker_id: 'w2', paid: true, paid_at: 'x' });
    expect(fake.db.job_templates[0]).toMatchObject({ flat_rate: 100, preferred_time: '11:00:00' });
  });

  it('a rate change recalculates each visit with its own extra cost, and its payment status', async () => {
    fake = createFakeSupabase({
      jobs: [visit(1, money), visit(2, { ...money, additional_costs_json: [{ amount: 25, description: 'Dump fee' }], total_amount: 125, payment_status: 'Paid' })],
      payments: [{ id: 'p1', job_id: 'j2', business_id: 'biz-1', amount: 125, is_void: false }], businesses: [biz], job_templates: [{ id: TPL, business_id: 'biz-1', flat_rate: 100 }],
    });
    await updateJob('j1', {}, 'all', { money: { rate: 120, rateType: 'Flat' }, business: biz });
    expect(job('j1')).toMatchObject({ flat_rate: 120, total_amount: 120 });
    expect(job('j2')).toMatchObject({ flat_rate: 120, total_amount: 145, additional_cost: 25, payment_status: 'Partial' });
    expect(fake.db.job_templates[0].flat_rate).toBe(120);
  });

  it('the paid tick stays on the edited visit', async () => {
    fake = createFakeSupabase({ jobs: [visit(1), visit(2)], workers: W, job_workers: [jw('j1', 'w1'), jw('j2', 'w1')] });
    await updateJob('j1', { worker_paid: true }, 'all');
    expect(helper('j1')).toMatchObject({ worker_id: 'w1', pay: 40, paid: true });
    expect(helper('j2')).toMatchObject({ worker_id: 'w1', pay: 40, paid: false });
  });

  it('a pay change reaches only unpaid visits of the same helper', async () => {
    fake = createFakeSupabase({ jobs: [1, 2, 3, 4].map(n => visit(n)), workers: W, job_workers: [jw('j1', 'w1'), jw('j2', 'w1'), jw('j3', 'w2'), jw('j4', 'w1', { paid: true, paid_at: 'x' })] });
    await updateJob('j1', { worker_pay: 55 }, 'all');
    expect(['j1', 'j2', 'j3', 'j4'].map(id => helper(id).pay)).toEqual([55, 55, 40, 40]);
  });

  it('a new helper goes on every visit except one whose helper was already paid', async () => {
    fake = createFakeSupabase({ jobs: [1, 2, 3].map(n => visit(n)), workers: W, job_workers: [jw('j1', 'w1'), jw('j3', 'w1', { paid: true, paid_at: 'x' })] });
    await updateJob('j1', { worker_id: 'w2', worker_pay: 50 }, 'all');
    expect(['j1', 'j2', 'j3'].map(id => helper(id).worker_id)).toEqual(['w2', 'w2', 'w1']);
    expect(helper('j2')).toMatchObject({ pay: 50, paid: false });
  });

  it('a visit that keeps its paid helper keeps its going-too tick', async () => {
    fake = createFakeSupabase({ jobs: [visit(1), visit(2), visit(3, { owner_attending: true })], workers: W, job_workers: [jw('j1', 'w1'), jw('j3', 'w1', { paid: true, paid_at: 'x' })] });
    await updateJob('j1', { worker_id: null, worker_pay: null, owner_attending: null }, 'all');
    expect(job('j2').owner_attending).toBeNull();
    expect(job('j3').owner_attending).toBe(true);
    expect(helper('j1')).toBeUndefined();
    expect(helper('j3').worker_id).toBe('w1');
  });

  it('a new date moves only the edited visit and clears its drive time', async () => {
    fake = createFakeSupabase({ jobs: [visit(1), visit(2), visit(3)] });
    await updateJob('j2', { scheduled_date: '2026-12-20', scheduled_time: '10:00' }, 'future');
    expect(['j1', 'j2', 'j3'].map(id => [job(id).scheduled_date, job(id).scheduled_time])).toEqual([
      ['2026-12-01', '09:00:00'], ['2026-12-20', '10:00:00'], ['2026-12-03', '10:00:00'],
    ]);
    expect(job('j2').ai_context).toEqual({ payment_method: 'Cash' });
    expect(job('j3').ai_context.drive_to).toBeDefined();
  });

  it.each([['later', '2026-12-20'], ['earlier', '2026-11-20']])('a failed helper save keeps the old date, so saving again reaches the same visits (moved %s)', async (_, newDate) => {
    const workers = [{ id: 'w1', business_id: 'biz-1', name: 'Pat Lee', person_type: 'worker' }];
    fake = createFakeSupabase({ jobs: [visit(1), visit(2), visit(3)], workers });
    const origFrom = fake.supabase.from;
    let failing = true;
    fake.supabase.from = (t) => {
      if (t === 'job_workers' && failing && fake.writes.some(w => w.table === 'jobs')) throw new Error('network down');
      return origFrom(t);
    };
    const save = () => updateJob('j2', { scheduled_date: newDate, worker_id: 'w1' }, 'future');
    await expect(save()).rejects.toThrow(/Tap Save again/);
    expect(job('j2').scheduled_date).toBe('2026-12-02');
    failing = false;
    await save();
    expect(job('j2').scheduled_date).toBe(newDate);
    expect(fake.db.job_workers.map(r => r.job_id).sort()).toEqual(['j2', 'j3']);
  });

  it('saves the edited visit last, so saving again after a failure repeats the whole change', async () => {
    fake = createFakeSupabase({ jobs: [visit(1), visit(2)] });
    await updateJob('j1', { service_name: 'Deep Clean' }, 'all');
    expect(fake.writes.filter(w => w.table === 'jobs').map(w => w.ids[0])).toEqual(['j2', 'j1']);
  });

  it('a tick-only change skips visits without a helper', async () => {
    fake = createFakeSupabase({ jobs: [visit(1), visit(2), visit(3)], workers: W, job_workers: [jw('j1', 'w1'), jw('j2', 'w2')] });
    await updateJob('j1', { owner_attending: true }, 'all');
    expect(['j1', 'j2', 'j3'].map(id => job(id).owner_attending ?? null)).toEqual([true, true, null]);
  });

  it('refuses a money change while the business settings are missing', async () => {
    fake = createFakeSupabase({ jobs: [visit(1, money)] });
    await expect(updateJob('j1', {}, 'all', { money: { rate: 5, rateType: 'Flat' }, business: null })).rejects.toThrow(/business settings/);
    expect(job('j1').flat_rate).toBe(100);
  });

  it('a single save that does not mention the tick leaves it alone', async () => {
    fake = createFakeSupabase({ jobs: [visit(1, { owner_attending: true })], workers: W, job_workers: [jw('j1', 'w1')] });
    await updateJob('j1', { worker_id: 'w1', worker_pay: 45, worker_paid: false }, 'this');
    expect(job('j1').owner_attending).toBe(true);
  });

  it('a changed note is reopened only where the old one was marked done', async () => {
    fake = createFakeSupabase({ jobs: [visit(1, { job_notes: 'a' }), visit(2, { job_notes: 'a', notes_resolved_at: 'x' }), visit(3, { job_notes: 'b', notes_resolved_at: 'x' })] });
    await updateJob('j1', { job_notes: 'b' }, 'all');
    expect(job('j2').notes_resolved_at).toBeNull();
    expect(job('j3').notes_resolved_at).toBe('x');
  });

  it('never edits or re-syncs a deleted visit', async () => {
    fake = createFakeSupabase({ jobs: [visit(1), visit(2, { deleted_at: '2026-12-01' })] });
    await updateJob('j1', { service_name: 'Deep Clean' }, 'all');
    expect(job('j2').service_name).toBe('Clean');
    expect(syncedIds()).toEqual(['j1']);
  });
});
