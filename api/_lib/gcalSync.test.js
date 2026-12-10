import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---- fake Google Calendar: events keyed by id, 409 on duplicate insert, 404 on missing ----
let events;
let gcalCalls;
let googleError;
let failHeldLookup;
let failTable; // name of a table whose reads fail (worker lookup failure tests)
const gErr = (code) => Object.assign(new Error(`google ${code}`), { code });

let reviveTombstones;
let onInsert;
vi.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: class { setCredentials() {} } },
    calendar: () => ({
      events: {
        insert: async ({ resource }) => {
          gcalCalls.push(['insert', resource.id]);
          if (googleError) throw googleError;
          const id = resource.id || 'rand' + events.size;
          if (events.has(id)) throw gErr(409); // live event OR cancelled tombstone
          events.set(id, { ...resource, id });
          if (onInsert) onInsert();
          return { data: { id } };
        },
        update: async ({ eventId, resource }) => {
          gcalCalls.push(['update', eventId]);
          const cur = events.get(eventId);
          if (!cur) throw gErr(404);
          if (cur.status === 'cancelled' && !reviveTombstones) throw gErr(410);
          events.set(eventId, { ...cur, ...resource });
          return { data: { id: eventId } };
        },
        delete: async ({ eventId }) => {
          gcalCalls.push(['delete', eventId]);
          const cur = events.get(eventId);
          if (!cur) throw gErr(404);
          if (cur.status === 'cancelled') throw gErr(410);
          events.set(eventId, { ...cur, status: 'cancelled' }); // Google keeps a tombstone
          return {};
        },
      },
    }),
  },
}));

// ---- in-memory supabase: only what the handler uses ----
let db;
function makeQuery(table) {
  const q = { filters: [], op: 'select', patch: null };
  const matches = () =>
    (db[table] || []).filter((r) =>
      q.filters.every(([kind, col, val]) => {
        const v = col.includes('->>')
          ? (r[col.split('->>')[0]] || {})[col.split('->>')[1]]
          : r[col];
        if (kind === 'eq') return v === val;
        if (kind === 'neq') return v !== val;
        if (kind === 'is') return (v ?? null) === val;
        if (kind === 'in') return val.includes(v);
        return true;
      }),
    );
  const api = {
    select: () => api,
    eq: (c, v) => (q.filters.push(['eq', c, v]), api),
    neq: (c, v) => (q.filters.push(['neq', c, v]), api),
    is: (c, v) => (q.filters.push(['is', c, v]), api),
    in: (c, v) => (q.filters.push(['in', c, v]), api),
    limit: () => api,
    update: (patch) => ((q.op = 'update'), (q.patch = patch), api),
    single: () => Promise.resolve({ data: matches()[0] ?? null, error: matches()[0] ? null : { message: 'none' } }),
    maybeSingle: () => Promise.resolve({ data: matches()[0] ?? null, error: null }),
    then: (res, rej) => {
      if (failTable === table) return Promise.resolve({ data: null, error: { message: `${table} down` } }).then(res, rej);
      if (failHeldLookup && q.filters.some(([k]) => k === 'neq')) return Promise.resolve({ data: null, error: { message: 'db down' } }).then(res, rej);
      if (q.op === 'update') matches().forEach((r) => Object.assign(r, q.patch));
      const rows = q.op === 'select' ? matches() : null;
      return Promise.resolve({ data: rows, error: null }).then(res, rej);
    },
  };
  return api;
}
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ from: makeQuery }) }));

const { default: handler, detEventId } = await import('../sync/gcal.js');

const BIZ = 'biz-1';
const J1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const J2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const mkJob = (id, ctx = {}, extra = {}) => ({
  id,
  business_id: BIZ,
  scheduled_date: '2026-10-13',
  scheduled_time: '09:15:00',
  estimated_hours: 2,
  service_name: 'Chores',
  job_notes: null,
  deleted_at: null,
  ai_context: ctx,
  clients: { first_name: 'Katie', last_name: 'S' },
  ...extra,
});
const live = () => [...events.values()].filter((e) => e.status !== 'cancelled');
const call = async (jobId, action) => {
  const out = {};
  const res = { status: (c) => ((out.code = c), res), json: (b) => ((out.body = b), res), send: () => res };
  await handler({ method: 'POST', body: { jobId, action } }, res);
  return out;
};

beforeEach(() => {
  events = new Map();
  gcalCalls = [];
  googleError = null;
  failHeldLookup = false;
  failTable = null;
  reviveTombstones = true;
  onInsert = null;
  db = {
    integrations: [{ business_id: BIZ, service_name: 'google_calendar', calendar_id: 'primary', refresh_token: 'rt' }],
    jobs: [],
    job_workers: [],
    workers: [],
    businesses: [{ id: BIZ, ai_profile: {} }],
  };
});

describe('gcal sync', () => {
  it('creates one event with a deterministic id and records it', async () => {
    db.jobs = [mkJob(J1)];
    const out = await call(J1, 'upsert');
    expect(out.body.eventId).toBe(detEventId(J1));
    expect(live().length).toBe(1);
    expect(db.jobs[0].ai_context.gcal_event_id).toBe(out.body.eventId);
  });

  it('moving a job updates its event in place (no second event)', async () => {
    db.jobs = [mkJob(J1)];
    await call(J1, 'upsert');
    db.jobs[0].scheduled_date = '2026-10-14';
    await call(J1, 'upsert');
    expect(live().length).toBe(1);
    expect(live()[0].start.dateTime).toContain('2026-10-14');
  });

  it('lost gcal_event_id re-finds its own event instead of orphaning it', async () => {
    db.jobs = [mkJob(J1)];
    await call(J1, 'upsert');
    db.jobs[0].ai_context = {}; // id lost (stale-snapshot overwrite)
    db.jobs[0].scheduled_date = '2026-10-14';
    await call(J1, 'upsert');
    expect(live().length).toBe(1);
    expect(live()[0].start.dateTime).toContain('2026-10-14');
  });

  it('two concurrent first syncs create exactly one event', async () => {
    db.jobs = [mkJob(J1)];
    await Promise.all([call(J1, 'upsert'), call(J1, 'upsert')]);
    expect(live().length).toBe(1);
  });

  it('a job whose stored id is held by another live job gets its own event', async () => {
    events.set('shared', { id: 'shared' });
    db.jobs = [mkJob(J1, { gcal_event_id: 'shared' }), mkJob(J2, { gcal_event_id: 'shared' })];
    await call(J1, 'upsert');
    expect(db.jobs[0].ai_context.gcal_event_id).toBe(detEventId(J1));
    // job 2 is now the only holder, so it keeps the original event
    await call(J2, 'upsert');
    expect(db.jobs[1].ai_context.gcal_event_id).toBe('shared');
    expect(live().length).toBe(2);
  });

  it('recreates when Google no longer has the stored event (404)', async () => {
    db.jobs = [mkJob(J1, { gcal_event_id: 'gone' })];
    const out = await call(J1, 'upsert');
    expect(out.body.eventId).toBe(detEventId(J1));
    expect(live().length).toBe(1);
  });

  it('delete removes the event; a missing event is not an error', async () => {
    db.jobs = [mkJob(J1)];
    await call(J1, 'upsert');
    expect((await call(J1, 'delete')).body.status).toBe('deleted');
    expect(live().length).toBe(0);
    expect((await call(J1, 'delete')).body.status).toBe('deleted');
  });

  it('delete with a lost stored id still removes the deterministic event', async () => {
    db.jobs = [mkJob(J1)];
    await call(J1, 'upsert');
    db.jobs[0].ai_context = {};
    await call(J1, 'delete');
    expect(live().length).toBe(0);
  });

  it('delete never removes an event another live job still holds', async () => {
    events.set('shared', { id: 'shared' });
    db.jobs = [mkJob(J1, { gcal_event_id: 'shared' }), mkJob(J2, { gcal_event_id: 'shared' })];
    const out = await call(J1, 'delete');
    expect(out.body.shared).toBe(true);
    expect(events.get('shared').status).not.toBe('cancelled');
  });

  it('write-back merges onto fresh ai_context instead of clobbering concurrent keys', async () => {
    db.jobs = [mkJob(J1, { drive_to: { duration: '8 mins' } })];
    await call(J1, 'upsert');
    expect(db.jobs[0].ai_context.drive_to).toEqual({ duration: '8 mins' });
  });

  it('re-syncing after the event was deleted revives it (no second event)', async () => {
    db.jobs = [mkJob(J1)];
    await call(J1, 'upsert');
    await call(J1, 'delete');
    expect(live().length).toBe(0);
    await call(J1, 'upsert');
    expect(live().length).toBe(1);
    expect(db.jobs[0].ai_context.gcal_event_id).toBe(detEventId(J1));
  });

  it("falls back to a fresh event if Google refuses to revive the deleted one (410)", async () => {
    reviveTombstones = false;
    db.jobs = [mkJob(J1)];
    await call(J1, 'upsert');
    await call(J1, 'delete');
    const out = await call(J1, 'upsert');
    expect(out.code).toBe(200);
    expect(live().length).toBe(1);
    expect(db.jobs[0].ai_context.gcal_event_id).not.toBe(detEventId(J1));
  });

  it('write-back keeps keys written to the row while the Google call was in flight', async () => {
    db.jobs = [mkJob(J1, { payment_method: 'Cash' })];
    // Another writer (drive-time patch) lands between the job read and the write-back.
    onInsert = () => { db.jobs[0].ai_context = { ...db.jobs[0].ai_context, drive_to: { duration: '9 mins' } }; };
    await call(J1, 'upsert');
    expect(db.jobs[0].ai_context.drive_to).toEqual({ duration: '9 mins' });
    expect(db.jobs[0].ai_context.payment_method).toBe('Cash');
    expect(db.jobs[0].ai_context.gcal_event_id).toBe(detEventId(J1));
  });

  it('never writes ai_context if the fresh re-read fails (would wipe other keys)', async () => {
    db.jobs = [mkJob(J1, { payment_method: 'Cash', drive_to: { duration: '8 mins' } })];
    const realFrom = db.jobs;
    // Make the re-read (second jobs select by id) fail by removing the row mid-flight.
    onInsert = () => { db.jobs = []; };
    const out = await call(J1, 'upsert');
    expect(out.code).toBe(500);
    expect(realFrom[0].ai_context).toEqual({ payment_method: 'Cash', drive_to: { duration: '8 mins' } });
  });

  it('persists token_expired on the integration when Google says invalid_grant', async () => {
    db.jobs = [mkJob(J1)];
    googleError = Object.assign(new Error('invalid_grant'), { response: { data: { error: 'invalid_grant' } } });
    const out = await call(J1, 'upsert');
    expect(out.body.status).toBe('token_expired');
    expect(db.integrations[0].sync_status).toBe('token_expired');
  });

  it('a cancelled sibling no longer holds a shared event, so the last job can delete it', async () => {
    events.set('shared', { id: 'shared' });
    db.jobs = [
      mkJob(J1, { gcal_event_id: 'shared' }, { job_status: 'Cancelled' }),
      mkJob(J2, { gcal_event_id: 'shared' }, { job_status: 'Cancelled' }),
    ];
    const out = await call(J2, 'delete');
    expect(out.body.shared).toBeUndefined();
    expect(events.get('shared').status).toBe('cancelled');
  });

  it('fails closed when the held-by-other lookup errors (never deletes a possibly shared event)', async () => {
    events.set('shared', { id: 'shared' });
    db.jobs = [mkJob(J1, { gcal_event_id: 'shared' })];
    failHeldLookup = true;
    const out = await call(J1, 'delete');
    expect(out.code).toBe(500);
    expect(events.get('shared').status).not.toBe('cancelled');
  });
});


// ---- assigned helper name on the event (title + description), never pay, never attendees ----
describe('gcal sync: assigned helper', () => {
  // Neutral client fixture (public repo).
  const mkJobAnn = (id) => mkJob(id, {}, { clients: { first_name: 'Ann', last_name: 'Rae' } });
  const W1 = 'w-1', W2 = 'w-2', OTHER_BIZ_W = 'w-x';
  const worker = (id, name, person_type = 'worker', extra = {}) => ({ id, business_id: BIZ, name, person_type, ...extra });
  const assign = (jobId, workerId, extra = {}) => ({ business_id: BIZ, job_id: jobId, worker_id: workerId, pay: 987, ...extra });
  const evt = (jobId = J1) => events.get(detEventId(jobId));

  it('one assigned worker: name in the title, labelled line in the description, no attendees, no pay', async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [worker(W1, 'Pat Lee')];
    db.job_workers = [assign(J1, W1)];
    await call(J1, 'upsert');
    expect(evt().summary).toBe('Chores - Ann Rae (Pat Lee)');
    expect(evt().description).toContain('🦸 Sidekick: Pat Lee');
    expect('attendees' in evt()).toBe(false);
    expect(JSON.stringify(evt())).not.toContain('987');
  });

  it("uses the business's own label, and Wingmom for staff", async () => {
    db.jobs = [mkJobAnn(J1)];
    db.businesses = [{ id: BIZ, ai_profile: { worker_labels: { worker: 'Helper', staff: 'Lead' } } }];
    db.workers = [worker(W1, 'Pat Lee'), worker(W2, 'Sam Ode', 'staff')];
    db.job_workers = [assign(J1, W1), assign(J1, W2)];
    await call(J1, 'upsert');
    expect(evt().description).toContain('Helper: Pat Lee');
    expect(evt().description).toContain('Lead: Sam Ode');
  });

  it('default labels: staff is Wingmom, worker is Sidekick', async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [worker(W1, 'Pat Lee'), worker(W2, 'Sam Ode', 'staff')];
    db.job_workers = [assign(J1, W1), assign(J1, W2)];
    await call(J1, 'upsert');
    expect(evt().description).toContain('🦸 Sidekick: Pat Lee');
    expect(evt().description).toContain('🌟 Wingmom: Sam Ode');
  });

  it('two assigned: both names joined with ", " in the title', async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [worker(W1, 'Pat Lee'), worker(W2, 'Sam Ode')];
    db.job_workers = [assign(J1, W1), assign(J1, W2)];
    await call(J1, 'upsert');
    expect(evt().summary).toBe('Chores - Ann Rae (Pat Lee, Sam Ode)');
  });

  it('none assigned: title and description exactly as before', async () => {
    db.jobs = [mkJobAnn(J1)];
    await call(J1, 'upsert');
    expect(evt().summary).toBe('Chores - Ann Rae');
    expect(evt().description).not.toMatch(/Sidekick|Wingmom/);
    expect(evt().description).toBe('Service: Chores\nClient: Ann Rae\n\nSynced from Supermom for Hire');
  });

  it('changed worker: the existing event is updated in place with the new name', async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [worker(W1, 'Pat Lee'), worker(W2, 'Sam Ode')];
    db.job_workers = [assign(J1, W1)];
    await call(J1, 'upsert');
    db.job_workers = [assign(J1, W2)]; // setJobWorkers: delete, then insert
    await call(J1, 'upsert');
    expect(live().length).toBe(1);
    expect(evt().summary).toBe('Chores - Ann Rae (Sam Ode)');
    expect(evt().description).not.toContain('Pat Lee');
  });

  it('removed worker: the name is gone from the existing event (title and description)', async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [worker(W1, 'Pat Lee')];
    db.job_workers = [assign(J1, W1)];
    await call(J1, 'upsert');
    expect(evt().summary).toContain('Pat Lee');
    db.job_workers = [];
    await call(J1, 'upsert');
    expect(evt().summary).toBe('Chores - Ann Rae');
    expect(JSON.stringify(evt())).not.toContain('Pat Lee');
  });

  it('worker lookup failure: the event still syncs without the name, and the error is logged', async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [worker(W1, 'Pat Lee')];
    db.job_workers = [assign(J1, W1)];
    failTable = 'job_workers';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await call(J1, 'upsert');
    expect(out.body.status).toBe('synced');
    expect(evt().summary).toBe('Chores - Ann Rae');
    expect(spy.mock.calls.some((c) => String(c[0]).includes('worker lookup failed'))).toBe(true);
    spy.mockRestore();
    // same when the second query (workers) fails
    failTable = 'workers';
    const spy2 = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await call(J1, 'upsert')).body.status).toBe('synced');
    expect(evt().summary).toBe('Chores - Ann Rae');
    spy2.mockRestore();
  });

  it("another business's worker is never shown", async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [{ id: OTHER_BIZ_W, business_id: 'biz-2', name: 'Zed Other', person_type: 'worker' }];
    db.job_workers = [assign(J1, OTHER_BIZ_W), { business_id: 'biz-2', job_id: J1, worker_id: OTHER_BIZ_W }];
    await call(J1, 'upsert');
    expect(JSON.stringify(evt())).not.toContain('Zed Other');
    expect(evt().summary).toBe('Chores - Ann Rae');
  });

  it('a soft-deleted worker who is still assigned keeps their name', async () => {
    db.jobs = [mkJobAnn(J1)];
    db.workers = [worker(W1, 'Pat Lee', 'worker', { deleted_at: '2026-10-01T00:00:00Z' })];
    db.job_workers = [assign(J1, W1)];
    await call(J1, 'upsert');
    expect(evt().summary).toBe('Chores - Ann Rae (Pat Lee)');
  });

  it('helper + owner_attending: true with owner_name appends "(and <ownerName>\'s going too)"', async () => {
    db.jobs = [{ ...mkJobAnn(J1), owner_attending: true }];
    db.businesses = [{ id: BIZ, owner_name: 'Alex', ai_profile: {} }];
    db.workers = [worker(W1, 'Pat Lee', 'staff')];
    db.job_workers = [assign(J1, W1)];
    await call(J1, 'upsert');
    expect(evt().description).toContain("🌟 Wingmom: Pat Lee (and Alex's going too)");
  });

  it('helper + owner_attending: true without owner_name appends "(+ owner)"', async () => {
    db.jobs = [{ ...mkJobAnn(J1), owner_attending: true }];
    db.businesses = [{ id: BIZ, owner_name: null, ai_profile: {} }];
    db.workers = [worker(W1, 'Pat Lee', 'staff')];
    db.job_workers = [assign(J1, W1)];
    await call(J1, 'upsert');
    expect(evt().description).toContain('🌟 Wingmom: Pat Lee (+ owner)');
  });

  it('helper + owner_attending: false or null keeps description unchanged', async () => {
    db.jobs = [{ ...mkJobAnn(J1), owner_attending: false }];
    db.businesses = [{ id: BIZ, owner_name: 'Alex', ai_profile: {} }];
    db.workers = [worker(W1, 'Pat Lee', 'staff')];
    db.job_workers = [assign(J1, W1)];
    await call(J1, 'upsert');
    expect(evt().description).toContain('🌟 Wingmom: Pat Lee');
    expect(evt().description).not.toContain('going too');
    expect(evt().description).not.toContain('+ owner');
  });
});
