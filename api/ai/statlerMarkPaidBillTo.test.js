import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeSupabase } from '../../src/data/fakeSupabase.testutil.js';

let fake;
vi.mock('@supabase/supabase-js', () => ({ createClient: () => fake.supabase }));

import handler from './[action].js';

const BIZ = '11111111-1111-4111-8111-111111111111';
process.env.VITE_SUPABASE_URL = 'http://x';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
process.env.STATLER_SECRET = 's3cret';

const job = (id, date, extra = {}) => ({
  id, business_id: BIZ, client_id: 'svc1', bill_to_client_id: null, scheduled_date: date, scheduled_time: '10:00:00',
  job_status: 'Completed', payment_status: '', total_amount: 100, deleted_at: null, ...extra,
});

const markPaid = async clientName => {
  const out = {};
  const res = { status: c => ((out.code = c), res), json: b => ((out.body = b), res) };
  await handler({
    method: 'POST', query: { action: 'statler-tool' }, headers: { authorization: 'Bearer s3cret' },
    body: { action: 'supermom_mark_paid', businessId: BIZ, args: { clientName } },
  }, res);
  return out;
};

describe('supermom_mark_paid honours Bill-To', () => {
  beforeEach(() => {
    fake = createFakeSupabase({
      clients: [
        { id: 'svc1', business_id: BIZ, first_name: 'Jane', last_name: 'Doe' },
        // A real blank-contact company: first_name mirrors the company name, last_name is empty.
        { id: 'co', business_id: BIZ, first_name: 'Acme Ltd', last_name: null, company_name: 'Acme Ltd' },
      ],
      jobs: [job('mine', '2026-10-01'), job('billed', '2026-10-05', { bill_to_client_id: 'co' })],
    });
  });

  it("marking the service client paid pays only her own job, recorded under her id", async () => {
    const out = await markPaid('Jane Doe');
    expect(out.code).toBe(200);
    expect(fake.db.payments).toHaveLength(1);
    expect(fake.db.payments[0]).toMatchObject({ job_id: 'mine', client_id: 'svc1' });
    expect(fake.db.jobs.find(j => j.id === 'billed').payment_status).toBe('');
  });

  it("marking the company paid pays the job billed to it, recorded under the company", async () => {
    const out = await markPaid('Acme Ltd');
    expect(out.code).toBe(200);
    expect(fake.db.payments).toHaveLength(1);
    expect(fake.db.payments[0]).toMatchObject({ job_id: 'billed', client_id: 'co' });
    expect(fake.db.jobs.find(j => j.id === 'mine').payment_status).toBe('');
  });

  it('refuses (nothing written) when the service client only has company-billed jobs left', async () => {
    fake.db.jobs = [job('billed', '2026-10-05', { bill_to_client_id: 'co' })];
    const out = await markPaid('Jane Doe');
    expect(out.code).toBe(200);
    expect(out.body.result).toMatch(/billed to a company/);
    expect(fake.writes).toHaveLength(0);
  });

  it('uses company_name in spoken reply instead of contact person name when set', async () => {
    fake.db.clients = [
      { id: 'co2', business_id: BIZ, first_name: 'Bob', last_name: 'Smith', company_name: 'North Star Co' },
    ];
    fake.db.jobs = [job('co-job', '2026-10-06', { bill_to_client_id: 'co2' })];
    const out = await markPaid('North Star Co');
    expect(out.code).toBe(200);
    expect(out.body.result).toContain('for North Star Co.');
    expect(out.body.result).not.toContain('Bob Smith');
  });

  it('uses company_name cleanly for a blank-contact company and falls back to person name for individuals', async () => {
    const coOut = await markPaid('Acme Ltd');
    expect(coOut.code).toBe(200);
    expect(coOut.body.result).toContain('for Acme Ltd.');
    expect(coOut.body.result).not.toContain('null');

    const personOut = await markPaid('Jane Doe');
    expect(personOut.code).toBe(200);
    expect(personOut.body.result).toContain('for Jane Doe.');
  });
});

describe('supermom_mark_paid records only what is still owed', () => {
  const pay = (amount, extra = {}) => ({
    id: `p${amount}`, business_id: BIZ, job_id: 'mine', client_id: 'svc1', amount, payment_method: 'Cash', is_void: false, ...extra,
  });
  const setUp = (payments, jobExtra = {}) => {
    fake = createFakeSupabase({
      clients: [{ id: 'svc1', business_id: BIZ, first_name: 'Jane', last_name: 'Doe' }],
      jobs: [job('mine', '2026-10-01', jobExtra)],
      payments,
    });
  };
  const added = () => fake.writes.filter(w => w.table === 'payments').flatMap(w => w.rows.map(r => r.amount));
  const status = () => fake.db.jobs[0].payment_status;

  it('a partly paid job gets only the rest', async () => {
    setUp([pay(60)], { payment_status: 'Partial' });
    const out = await markPaid('Jane Doe');
    expect(added()).toEqual([40]);
    expect(status()).toBe('Paid');
    expect(out.body.result).toContain('$40.00');
    expect(out.body.result).toContain('$60.00');
  });

  it('counts applied credit, ignores voided payments, and stays exact to the cent', async () => {
    setUp([pay(33.1, { payment_method: 'Credit' }), pay(33.2), pay(50, { is_void: true })], { payment_status: 'Partial' });
    await markPaid('Jane Doe');
    expect(added()).toEqual([33.7]);
  });

  it('adds no payment when the job is already covered, but still marks it Paid', async () => {
    setUp([pay(100)], { payment_status: 'Partial' });
    const out = await markPaid('Jane Doe');
    expect(added()).toEqual([]);
    expect(status()).toBe('Paid');
    expect(out.body.result).toMatch(/already paid/);
  });

  it('a retry after the status update failed does not record the payment twice', async () => {
    setUp([]);
    const from = fake.supabase.from;
    let failing = true;
    fake.supabase.from = t => {
      const b = from(t);
      if (t !== 'jobs') return b;
      const update = b.update;
      b.update = patch => (failing ? { eq() { return this; }, then: ok => ok({ error: { message: 'down' } }) } : update(patch));
      return b;
    };
    expect((await markPaid('Jane Doe')).code).toBe(500);
    failing = false;
    expect((await markPaid('Jane Doe')).code).toBe(200);
    expect(added()).toEqual([100]);
    expect(status()).toBe('Paid');
  });

  it('writes nothing when earlier payments cannot be read', async () => {
    setUp([pay(60)], { payment_status: 'Partial' });
    const from = fake.supabase.from;
    fake.supabase.from = t => {
      const b = from(t);
      if (t === 'payments') b.select = () => ({ eq() { return this; }, then: ok => ok({ data: null, error: { message: 'down' } }) });
      return b;
    };
    expect((await markPaid('Jane Doe')).code).toBe(500);
    expect(fake.writes).toHaveLength(0);
  });
});
