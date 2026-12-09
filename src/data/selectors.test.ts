import { describe, it, expect } from 'vitest';
import { toDisplayJob, toDisplayClient } from './selectors';

// toDisplayJob no longer does its own worker lookup — jobsRepo's decorateJob
// already attaches `workers` (job_workers rows) plus derived `worker_id` /
// `worker_name` / `worker_pay` / `worker_paid` / `assignee_type` onto the raw
// job row before it reaches here. These tests lock that pass-through contract.

describe('toDisplayJob — worker fields', () => {
  it('defaults to empty/null worker fields when no workers are assigned', () => {
    const d = toDisplayJob({ id: 'j1', workers: [] })!;
    expect(d.workers).toEqual([]);
    expect(d.worker_id).toBeNull();
    expect(d.worker_name).toBeNull();
    expect(d.worker_pay).toBeNull();
    expect(d.worker_paid).toBe(false);
    expect(d.assignee_type).toBeNull();
  });

  it('passes through the assigned worker fields already attached to the job row', () => {
    const d = toDisplayJob({
      id: 'j1',
      worker_id: 'w1',
      worker_name: 'Jane',
      worker_pay: 75,
      worker_paid: true,
      assignee_type: 'worker',
      workers: [{ id: 'jw1', worker_id: 'w1', name: 'Jane', person_type: 'worker', pay: 75, paid: true, paid_at: '2026-07-20' }],
    })!;
    expect(d.worker_id).toBe('w1');
    expect(d.worker_name).toBe('Jane');
    expect(d.worker_pay).toBe(75);
    expect(d.worker_paid).toBe(true);
    expect(d.assignee_type).toBe('worker');
    expect(d.workers).toHaveLength(1);
    expect(d.workers[0].name).toBe('Jane');
  });

  it('handles a job row with no workers field at all (defensive default)', () => {
    const d = toDisplayJob({ id: 'j1' })!;
    expect(d.workers).toEqual([]);
    expect(d.worker_paid).toBe(false);
  });
});

describe('toDisplayJob — notes_resolved_at', () => {
  it('maps notes_resolved_at from the raw row', () => {
    const d = toDisplayJob({ id: 'j1', notes_resolved_at: '2026-09-18T10:00:00Z' })!;
    expect(d.notes_resolved_at).toBe('2026-09-18T10:00:00Z');
  });

  it('defaults to null when the row has no notes_resolved_at', () => {
    const d = toDisplayJob({ id: 'j1' })!;
    expect(d.notes_resolved_at).toBeNull();
  });
});

describe('toDisplayClient — pending note', () => {
  it('maps pending_note and pending_note_source_job_id from the raw row', () => {
    const d = toDisplayClient({
      id: 'c1',
      first_name: 'Ann',
      last_name: 'Rae',
      pending_note: 'Call before showing up next time',
      pending_note_source_job_id: 'j99',
    } as any)!;
    expect(d.pendingNote).toBe('Call before showing up next time');
    expect(d.pendingNoteSourceJobId).toBe('j99');
  });

  it('defaults to empty/null when there is no pending note', () => {
    const d = toDisplayClient({ id: 'c1', first_name: 'Ann' } as any)!;
    expect(d.pendingNote).toBe('');
    expect(d.pendingNoteSourceJobId).toBeNull();
  });
});

describe('toDisplayJob — credit_paid', () => {
  it('maps credit_paid from creditPaidByJobId lookup', () => {
    const d = toDisplayJob({ id: 'j1' }, {}, {}, {}, { j1: 45 })!;
    expect(d.credit_paid).toBe(45);
  });

  it('defaults to 0 when creditPaidByJobId is omitted or job not present', () => {
    const d1 = toDisplayJob({ id: 'j1' })!;
    expect(d1.credit_paid).toBe(0);

    const d2 = toDisplayJob({ id: 'j1' }, {}, {}, {}, {})!;
    expect(d2.credit_paid).toBe(0);
  });
});

// --- Bill-To (v0.13.122) -------------------------------------------------------------

const completedUnpaid = (id: string, extra: Record<string, unknown> = {}) => ({
  id, client_id: 'svc1', bill_to_client_id: null, job_status: 'Completed', payment_status: '',
  pricing_type: 'Flat', flat_rate: 100, scheduled_at: '2026-10-05T14:00:00Z', service_name: 'Cleaning', ...extra,
});

describe('toDisplayClient — bill-to', () => {
  const svc1 = { id: 'svc1', first_name: 'Jane', last_name: 'Doe' };
  const co = { id: 'co', first_name: 'Sam', last_name: 'Roe', company_name: 'Acme Ltd' };
  const jobs = [
    completedUnpaid('own'),
    completedUnpaid('billed', { bill_to_client_id: 'co' }),
    completedUnpaid('billed2', { bill_to_client_id: 'co' }),
  ];
  const names = { svc1: 'Jane Doe', co: 'Acme Ltd' };

  it('the service client owes only the jobs not billed elsewhere, and sees the others as billed', () => {
    const d = toDisplayClient(svc1, jobs as never, {}, names)!;
    expect(d.owed).toBe(true);
    expect(d.amt).toBe('$100.00');
    const byId = Object.fromEntries(d.history.map(h => [h.id, h]));
    expect(byId.own.status).toBe('unpaid');
    expect(byId.billed.status).toBe('billed');
    expect(byId.billed.billedTo).toBe('Acme Ltd');
    expect(d.stats.totalBilled).toBe(100);
  });

  it('a client whose every job is billed elsewhere owes nothing', () => {
    const d = toDisplayClient(svc1, [jobs[1], jobs[2]] as never, {}, names)!;
    expect(d.owed).toBe(false);
    expect(d.amt).toBe('');
  });

  it('the company owes the jobs billed to it and sees whose they are', () => {
    const d = toDisplayClient(co, [jobs[1], jobs[2]] as never, {}, names)!;
    expect(d.owed).toBe(true);
    expect(d.amt).toBe('$200.00');
    expect(d.history[0].status).toBe('unpaid');
    expect(d.history[0].billedTo).toBeNull();
    expect(d.history[0].serviceFor).toBe('Jane Doe');
    expect(d.isCompany).toBe(true);
    expect(d.name).toBe('Acme Ltd');
    expect(d.contactName).toBe('Sam Roe');
  });

  it('partial payments reduce what the company owes', () => {
    const d = toDisplayClient(co, [jobs[1], jobs[2]] as never, { billed: 100 }, names)!;
    expect(d.amt).toBe('$100.00');
  });

  it('formats the street with the unit', () => {
    const d = toDisplayClient({ id: 'x', first_name: 'A', street: '123 Main St', unit_number: '4', city: 'Georgetown' }, [], {}, {})!;
    expect(d.address).toBe('4-123 Main St, Georgetown');
  });
});

describe('toDisplayJob — billing client', () => {
  const lookup = {
    svc1: toDisplayClient({ id: 'svc1', first_name: 'Jane' }, [])!,
    co: toDisplayClient({ id: 'co', first_name: 'Sam', company_name: 'Acme Ltd' }, [])!,
  };
  it('exposes the billing client when billed elsewhere', () => {
    const d = toDisplayJob({ id: 'j', client_id: 'svc1', bill_to_client_id: 'co' } as never, lookup)!;
    expect(d.client_name).toBe('Jane');
    expect(d.billed_elsewhere).toBe(true);
    expect(d.billing_client_id).toBe('co');
    expect(d.billing_client_name).toBe('Acme Ltd');
  });
  it('is the service client when there is no bill-to', () => {
    const d = toDisplayJob({ id: 'j', client_id: 'svc1', bill_to_client_id: null } as never, lookup)!;
    expect(d.billed_elsewhere).toBe(false);
    expect(d.billing_client_id).toBe('svc1');
    expect(d.billing_client_name).toBe('Jane');
  });
});

describe('toDisplayJob — service location', () => {
  const clients = { c1: { id: 'c1', name: 'Pat', init: 'P', color: '#111', address: '1 Client St, Georgetown', raw: {} } } as never;
  const base = { id: 'j1', client_id: 'c1', scheduled_date: '2026-12-10', scheduled_time: '09:00' };
  it('uses the client address when the job has no service location', () => {
    expect(toDisplayJob(base as never, clients)?.address).toBe('1 Client St, Georgetown');
  });
  it('uses the service address (maps, drive time, calendar) when set', () => {
    const j = toDisplayJob({ ...base, service_location: { street: '9 Oak', city: 'Acton', contact_name: 'Jo' } } as never, clients);
    expect(j?.address).toBe('9 Oak, Acton');
    expect(j?.service_location?.contact_name).toBe('Jo');
  });
  it('keeps the client address for a contact-only override', () => {
    const j = toDisplayJob({ ...base, service_location: { contact_name: 'Jo' } } as never, clients);
    expect(j?.address).toBe('1 Client St, Georgetown');
  });
});
