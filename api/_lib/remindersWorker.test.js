import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const sentNotifications = [];
vi.mock('web-push', () => ({
  default: {
    setVapidDetails: vi.fn(),
    sendNotification: vi.fn(async (_sub, payload) => {
      sentNotifications.push(JSON.parse(payload));
    }),
  },
}));

import { runPushSweep } from '../reminders/[action].js';
import { torontoDateStr } from './torontoTime.js';

const BIZ = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const J1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const W1 = 'bbbbbbbb-0000-4000-8000-000000000001';

// Minimal in-memory Supabase query mock supporting the exact tables/filters
// used by runPushSweep (businesses, jobs, job_workers, workers, payments,
// push_log, users, push_subscriptions).
function makeFakeSb({ jobs = [], job_workers = [], workers = [], failTable = null } = {}) {
  const pushLogs = [];
  const tables = {
    businesses: [{ id: BIZ, push_alerts_enabled: true, deleted_at: null }],
    jobs,
    job_workers,
    workers,
    payments: [],
    users: [{ id: OWNER_ID, business_id: BIZ, role: 'owner' }],
    push_subscriptions: [{ id: 'sub-1', business_id: BIZ, user_id: OWNER_ID, endpoint: 'https://push.example/1', p256dh: 'k', auth: 'a', fail_count: 0 }],
    push_log: pushLogs,
  };

  function query(table) {
    let rows = [...(tables[table] || [])];
    const filters = [];
    let isInsert = false;
    let insertRow = null;
    let isUpdate = false;

    const exec = () => {
      if (failTable === table) return { data: null, error: { message: `${table} db error` } };
      if (isInsert) {
        const rec = { id: `log-${pushLogs.length + 1}`, ...insertRow };
        pushLogs.push(rec);
        return { data: rec, error: null };
      }
      if (isUpdate) return { data: null, error: null };
      const matched = rows.filter(r => filters.every(fn => fn(r)));
      return { data: matched, error: null };
    };

    const q = {
      select: () => q,
      insert: (row) => { isInsert = true; insertRow = row; return q; },
      update: () => { isUpdate = true; return q; },
      delete: () => { isUpdate = true; return q; },
      eq: (col, val) => { filters.push(r => r[col] === val); return q; },
      neq: (col, val) => { filters.push(r => r[col] !== val); return q; },
      is: (col, val) => { filters.push(r => (val === null ? r[col] == null : r[col] === val)); return q; },
      not: (col, op, val) => {
        if (op === 'is' && val === null) filters.push(r => r[col] != null);
        return q;
      },
      in: (col, vals) => { filters.push(r => vals.includes(r[col])); return q; },
      single: () => Promise.resolve(exec()),
      maybeSingle: () => Promise.resolve(exec()),
      then: (resolve, reject) => Promise.resolve(exec()).then(resolve, reject),
    };
    return q;
  }

  return { from: query, pushLogs };
}

describe('reminders sweep — owner_attending & assigned helpers', () => {
  const FIXED_NOW = new Date('2026-12-10T14:25:00Z'); // 9:25 AM Toronto (EST)

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
    sentNotifications.length = 0;
    process.env.VITE_VAPID_PUBLIC_KEY = 'pub';
    process.env.VAPID_PRIVATE_KEY = 'priv';
    process.env.VAPID_SUBJECT = 'mailto:test@example.com';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const makeLeaveDueJob = (extra = {}) => ({
    id: J1,
    business_id: BIZ,
    client_id: 'c1',
    bill_to_client_id: null,
    service_location: null,
    job_status: 'Scheduled',
    deleted_at: null,
    // Starts at 10:00 AM Toronto; default 30-min drive -> leaveAt 9:30 AM -> due at 9:20–10:00 AM (now is 9:25 AM).
    scheduled_date: torontoDateStr(0),
    scheduled_time: '10:00:00',
    estimated_hours: 1,
    job_notes: null,
    ai_context: {},
    owner_attending: null,
    clients: { first_name: 'Ann', last_name: 'Rae', street: '1 Main St' },
    ...extra,
  });

  const makeWrapupDueJob = (extra = {}) => ({
    id: J1,
    business_id: BIZ,
    client_id: 'c1',
    bill_to_client_id: null,
    service_location: null,
    job_status: 'Scheduled',
    deleted_at: null,
    // 8:30–9:30 AM Toronto -> endAt 9:30 AM -> wrap-up due 9:15–9:30 AM (now is 9:25 AM).
    scheduled_date: torontoDateStr(0),
    scheduled_time: '08:30:00',
    estimated_hours: 1,
    job_notes: null,
    ai_context: {},
    owner_attending: false,
    clients: { first_name: 'Ann', last_name: 'Rae', street: '1 Main St' },
    ...extra,
  });

  it('helper-only job skips the leave push', async () => {
    const sb = makeFakeSb({
      jobs: [makeLeaveDueJob({ owner_attending: false })],
      job_workers: [{ business_id: BIZ, job_id: J1, worker_id: W1 }],
      workers: [{ id: W1, business_id: BIZ, name: 'Pat Lee', person_type: 'staff' }],
    });
    const res = await runPushSweep(sb);
    expect(res.sent).toBe(0);
    expect(sentNotifications).toEqual([]);
  });

  it('helper + owner_attending: true sends the leave push', async () => {
    const sb = makeFakeSb({
      jobs: [makeLeaveDueJob({ owner_attending: true })],
      job_workers: [{ business_id: BIZ, job_id: J1, worker_id: W1 }],
      workers: [{ id: W1, business_id: BIZ, name: 'Pat Lee', person_type: 'staff' }],
    });
    const res = await runPushSweep(sb);
    expect(res.sent).toBe(1);
    expect(sentNotifications[0].kind).toBe('leave');
  });

  it('worker lookup failure fails open and still sends the leave push', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sb = makeFakeSb({
      jobs: [makeLeaveDueJob({ owner_attending: false })],
      job_workers: [{ business_id: BIZ, job_id: J1, worker_id: W1 }],
      workers: [{ id: W1, business_id: BIZ, name: 'Pat Lee', person_type: 'staff' }],
      failTable: 'job_workers',
    });
    const res = await runPushSweep(sb);
    spy.mockRestore();
    expect(res.sent).toBe(1);
    expect(sentNotifications[0].kind).toBe('leave');
  });

  it('wrap-up push still fires for a helper-only job and names the assigned helper', async () => {
    const sb = makeFakeSb({
      jobs: [makeWrapupDueJob({ owner_attending: false })],
      job_workers: [{ business_id: BIZ, job_id: J1, worker_id: W1 }],
      workers: [{ id: W1, business_id: BIZ, name: 'Pat Lee', person_type: 'staff' }],
    });
    const res = await runPushSweep(sb);
    expect(res.sent).toBe(1);
    expect(sentNotifications[0].kind).toBe('wrapup');
    expect(sentNotifications[0].body).toContain('Pat Lee');
  });
});
