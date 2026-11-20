import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeSupabase } from './fakeSupabase.testutil';
import { billToChangeBlocker } from '../lib/billTo';

let fake;
vi.mock('../lib/supabase', () => ({
  get supabase() { return fake.supabase; },
  authHeaders: async () => ({}),
}));
vi.mock('./currentBusiness', () => ({ getCurrentBusinessId: async () => 'biz-1' }));

const { recordPayment, setJobBillTo, fetchOutstandingJobsForClient, fetchClientUnpaidBalance, createJob, revertJobToPreCompletion, hardDeleteJob } = await import('./jobsRepo');

const BIZ = { id: 'biz-1', hst_rate: 0.13, tax_enabled: false, hourly_rate: 60 };
const job = (id, date, extra = {}) => ({
  id, business_id: 'biz-1', client_id: 'svc1', bill_to_client_id: null, scheduled_date: date,
  job_status: 'Scheduled', payment_status: '', pricing_type: 'Flat', flat_rate: 100, tax_enabled: null,
  deleted_at: null, service_name: 'Cleaning', template_id: null, ...extra,
});
const credit = (id, client_id, amount, kind = 'issued', job_id = 'old') => ({ id, business_id: 'biz-1', client_id, job_id, amount, kind });
const inv = (id, extra = {}) => ({ id, business_id: 'biz-1', client_id: 'svc1', status: 'Draft', kind: 'job', total_amount: 0, invoice_number: '2026-001', ...extra });
const link = (invoice_id, job_id) => ({ id: `l-${invoice_id}-${job_id}`, business_id: 'biz-1', invoice_id, job_id });

beforeEach(() => {
  globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
});

describe('billToChangeBlocker', () => {
  const completed = { job_status: 'Completed' };
  it('never blocks Scheduled or Cancelled jobs', () => {
    expect(billToChangeBlocker({ job: { job_status: 'Scheduled' } })).toBeNull();
    expect(billToChangeBlocker({ job: { job_status: 'Cancelled' }, invoice: { kind: 'period', status: 'Draft' } })).toBeNull();
  });
  it('allows a Completed job on an unsent per-job invoice even if it shows Paid', () => {
    expect(billToChangeBlocker({ job: completed, invoice: { kind: 'job', status: 'Paid' }, invoiceJobs: [{ invoice_sent_at: null, receipt_sent_at: null }] })).toBeNull();
  });
  it('blocks a job on a period invoice, an emailed invoice, or paid with credit', () => {
    expect(billToChangeBlocker({ job: completed, invoice: { kind: 'period', status: 'Draft' } })).toMatch(/period/);
    expect(billToChangeBlocker({ job: completed, invoice: { kind: 'job', status: 'Draft' }, invoiceJobs: [{ invoice_sent_at: '2026-10-01' }] })).toMatch(/emailed/);
    expect(billToChangeBlocker({ job: completed, invoice: { kind: 'job', status: 'Paid' }, invoiceJobs: [{ receipt_sent_at: '2026-10-01' }] })).toMatch(/emailed/);
    expect(billToChangeBlocker({ job: completed, hasCreditPayment: true })).toMatch(/credit/);
    expect(billToChangeBlocker({ job: completed, hasIssuedCredit: true })).toMatch(/issued account credit/);
  });
  it('ignores a Void invoice', () => {
    expect(billToChangeBlocker({ job: completed, invoice: { kind: 'period', status: 'Void' } })).toBeNull();
  });
});

describe('recordPayment bills the billing client', () => {
  const run = (jobRow, extraDb = {}, amount = 100) => {
    fake = createFakeSupabase({ businesses: [BIZ], jobs: [jobRow], ...extraDb });
    return recordPayment(jobRow.id, amount, 'Cash', null, 1, null, [], null, null, null);
  };

  it('company-billed job: payment is recorded under the company and The service client\'s credit is untouched', async () => {
    await run(job('j1', '2026-10-05', { bill_to_client_id: 'co' }), { client_credits: [credit('k', 'svc1', 500)] }, 0);
    expect(fake.db.payments).toEqual([]); // nothing paid; her $500 credit not applied
    expect(fake.db.client_credits).toHaveLength(1);
  });

  it('B5: company-billed job: the company credit is NOT auto-applied at wrap-up (used when the period invoice is settled)', async () => {
    await run(job('j1', '2026-10-05', { bill_to_client_id: 'co' }), { client_credits: [credit('k', 'svc1', 500), credit('c', 'co', 40)] }, 0);
    expect(fake.db.payments).toEqual([]);
    expect(fake.db.client_credits.filter(c => c.kind === 'applied')).toEqual([]);
  });

  it('company-billed job: a cash payment still belongs to the company', async () => {
    await run(job('j1', '2026-10-05', { bill_to_client_id: 'co' }), { client_credits: [credit('c', 'co', 40)] }, 60);
    expect(fake.db.payments.map(x => [x.client_id, x.amount, x.payment_method])).toEqual([['co', 60, 'Cash']]);
  });

  it('company-billed job: overpay becomes credit for the company, not the service client', async () => {
    await run(job('j1', '2026-10-05', { bill_to_client_id: 'co' }), {}, 130);
    expect(fake.db.payments.map(x => x.client_id)).toEqual(['co']);
    expect(fake.db.client_credits.map(c => [c.client_id, c.kind, c.amount])).toEqual([['co', 'issued', 30]]);
  });

  it('a job with no bill-to behaves as before: service client credit is applied under their id', async () => {
    await run(job('j1', '2026-10-05'), { client_credits: [credit('k', 'svc1', 25)] }, 0);
    expect(fake.db.payments.map(x => [x.client_id, x.amount, x.payment_method])).toEqual([['svc1', 25, 'Credit']]);
    expect(fake.db.client_credits.filter(c => c.kind === 'applied').map(c => [c.client_id, c.amount])).toEqual([['svc1', -25]]);
  });

  it('a job with no bill-to: cash payment is recorded under the service client', async () => {
    await run(job('j1', '2026-10-05'), {}, 100);
    expect(fake.db.payments.map(x => [x.client_id, x.amount, x.payment_method])).toEqual([['svc1', 100, 'Cash']]);
  });

  it('does not create a per-job invoice for a company-billed job, but does for a normal one', async () => {
    await run(job('j1', '2026-10-05', { bill_to_client_id: 'co' }), {}, 0);
    expect(fake.db.invoices ?? []).toHaveLength(0);
    await run(job('j2', '2026-10-05'), {}, 0);
    expect(fake.db.invoices).toHaveLength(1);
  });
});

describe('billing-client queries', () => {
  const rows = () => [
    job('own-unpaid', '2026-10-01', { job_status: 'Completed' }),
    job('billed-unpaid', '2026-10-05', { job_status: 'Completed', bill_to_client_id: 'co' }),
    job('billed-unpaid-2', '2026-10-13', { job_status: 'Completed', bill_to_client_id: 'co' }),
    job('paid', '2026-10-19', { job_status: 'Completed', payment_status: 'Paid' }),
  ];

  it('fetchOutstandingJobsForClient: The service client does not get company-billed jobs; the company gets them', async () => {
    fake = createFakeSupabase({ businesses: [BIZ], jobs: rows() });
    expect((await fetchOutstandingJobsForClient('svc1', 'other')).map(j => j.id)).toEqual(['own-unpaid']);
    expect((await fetchOutstandingJobsForClient('co', 'other')).map(j => j.id)).toEqual(['billed-unpaid', 'billed-unpaid-2']);
  });

  it('fetchClientUnpaidBalance: The service client owes only her own; the company owes the billed ones', async () => {
    fake = createFakeSupabase({ businesses: [BIZ], jobs: rows(), payments: [{ id: 'p', job_id: 'paid', amount: 100, is_void: false }] });
    expect((await fetchClientUnpaidBalance('svc1', 'x', BIZ)).amount).toBe(100);
    expect((await fetchClientUnpaidBalance('co', 'x', BIZ)).amount).toBe(200);
  });
});

describe('createJob', () => {
  it('stores bill_to on a single job and normalises same-as-client to NULL', async () => {
    fake = createFakeSupabase({ businesses: [BIZ] });
    await createJob({ client_id: 'svc1', bill_to_client_id: 'co', scheduled_date: '2026-12-01', scheduled_time: '10:00', service_name: 'Cleaning', pricing_type: 'Flat', flat_rate: 100 });
    await createJob({ client_id: 'svc1', bill_to_client_id: 'svc1', scheduled_date: '2026-12-02', scheduled_time: '10:00', service_name: 'Cleaning', pricing_type: 'Flat', flat_rate: 100 });
    expect(fake.db.jobs.map(j => j.bill_to_client_id)).toEqual(['co', null]);
  });

  it('a recurring series stores bill_to on the template and every generated visit', async () => {
    fake = createFakeSupabase({ businesses: [BIZ] });
    await createJob({ client_id: 'svc1', bill_to_client_id: 'co', scheduled_date: '2026-12-01', scheduled_time: '10:00', service_name: 'Cleaning', pricing_type: 'Flat', flat_rate: 100, ai_context: { recurrence_rule: 'Monthly' } });
    expect(fake.db.job_templates[0].bill_to_client_id).toBe('co');
    expect(fake.db.jobs.length).toBeGreaterThan(1);
    expect(fake.db.jobs.every(j => j.bill_to_client_id === 'co')).toBe(true);
  });
});

describe('setJobBillTo', () => {
  const seed = (extra = {}) => createFakeSupabase({
    businesses: [BIZ],
    clients: [{ id: 'co', business_id: 'biz-1' }, { id: 'svc1', business_id: 'biz-1' }],
    job_templates: [{ id: 't1', business_id: 'biz-1', client_id: 'svc1', bill_to_client_id: null }],
    jobs: [
      job('sep28', '2026-09-28', { job_status: 'Completed', payment_status: 'Paid', template_id: 't1' }),
      job('oct5', '2026-10-05', { job_status: 'Completed', payment_status: 'Paid', template_id: 't1' }),
      job('oct13', '2026-10-13', { job_status: 'Completed', payment_status: 'Paid', template_id: 't1' }),
      job('oct19', '2026-10-19', { job_status: 'Completed', payment_status: 'Paid', template_id: 't1' }),
      job('nov4', '2026-11-04', { job_status: 'Completed', payment_status: 'Paid', template_id: 't1' }),
      job('dec1', '2026-12-01', { template_id: 't1' }),
      job('dec8', '2026-12-08', { template_id: 't1', job_status: 'Cancelled' }),
    ],
    invoices: [inv('i-sep'), inv('i-oct5', { status: 'Paid' }), inv('i-oct13', { status: 'Paid' }), inv('i-oct19', { status: 'Paid' }), inv('i-nov4', { status: 'Paid' })],
    invoice_jobs: [link('i-sep', 'sep28'), link('i-oct5', 'oct5'), link('i-oct13', 'oct13'), link('i-oct19', 'oct19'), link('i-nov4', 'nov4')],
    ...extra,
  });
  const billTo = id => fake.db.jobs.find(j => j.id === id).bill_to_client_id;

  it('"this and every later visit" reaches Completed unsent (even Paid) and Scheduled jobs, not earlier ones, plus the template', async () => {
    fake = seed();
    const res = await setJobBillTo('oct5', 'co', 'future');
    expect(res).toEqual({ updated: 5, skipped: [] });
    expect(['sep28', 'oct5', 'oct13', 'oct19', 'nov4', 'dec1', 'dec8'].map(billTo)).toEqual([null, 'co', 'co', 'co', 'co', 'co', null]);
    expect(fake.db.job_templates[0].bill_to_client_id).toBe('co');
  });

  it('voids the per-job invoices the moved jobs leave, keeps the untouched ones', async () => {
    fake = seed();
    await setJobBillTo('oct5', 'co', 'future');
    const status = id => fake.db.invoices.find(i => i.id === id).status;
    expect(['i-sep', 'i-oct5', 'i-oct13', 'i-oct19', 'i-nov4'].map(status)).toEqual(['Draft', 'Void', 'Void', 'Void', 'Void']);
    expect(fake.db.invoice_jobs.map(l => l.job_id)).toEqual(['sep28']);
  });

  it('skips (and reports) a Completed job whose invoice was emailed or that is on a period invoice', async () => {
    fake = seed();
    fake.db.jobs.find(j => j.id === 'oct13').invoice_sent_at = '2026-10-14T00:00:00Z';
    fake.db.invoices.push(inv('p1', { kind: 'period', client_id: 'co' }));
    fake.db.invoice_jobs = fake.db.invoice_jobs.filter(l => l.job_id !== 'nov4');
    fake.db.invoice_jobs.push(link('p1', 'nov4'));
    const res = await setJobBillTo('oct5', 'co', 'future');
    expect(res.updated).toBe(3); // oct5, oct19, dec1
    expect(res.skipped.map(s => [s.id, s.reason])).toEqual([['oct13', 'its invoice was already emailed'], ['nov4', 'it is already on a period invoice']]);
    expect(billTo('oct13')).toBeNull();
    expect(billTo('nov4')).toBeNull();
  });

  it('scope "this" throws on a locked job and changes nothing', async () => {
    fake = seed();
    fake.db.jobs.find(j => j.id === 'oct5').receipt_sent_at = '2026-10-06T00:00:00Z';
    await expect(setJobBillTo('oct5', 'co', 'this')).rejects.toThrow(/emailed/);
    expect(fake.writes).toHaveLength(0);
  });

  it('scope "this" touches one job only (and not the template)', async () => {
    fake = seed();
    await setJobBillTo('dec1', 'co', 'this');
    expect(['oct5', 'dec1'].map(billTo)).toEqual([null, 'co']);
    expect(fake.db.job_templates[0].bill_to_client_id).toBeNull();
  });

  it('clearing the bill-to gives a Completed job its per-job invoice back', async () => {
    fake = seed();
    await setJobBillTo('oct5', 'co', 'this');
    expect(fake.db.invoice_jobs.some(l => l.job_id === 'oct5')).toBe(false);
    await setJobBillTo('oct5', '', 'this');
    expect(billTo('oct5')).toBeNull();
    expect(fake.db.invoice_jobs.some(l => l.job_id === 'oct5')).toBe(true);
  });

  it('refuses a bill-to client that is not in this business', async () => {
    fake = seed();
    await expect(setJobBillTo('dec1', 'someone-else', 'this')).rejects.toThrow(/could not be found/);
  });

  it('a job whose Credit payment spent account credit is not movable', async () => {
    fake = seed({ payments: [{ id: 'p', business_id: 'biz-1', job_id: 'oct5', amount: 100, payment_method: 'Credit', is_void: false }] });
    await expect(setJobBillTo('oct5', 'co', 'this')).rejects.toThrow(/credit/);
  });

  it('A2: a job that issued overpay credit is not movable (the credit sits on the old billing client)', async () => {
    fake = seed({ client_credits: [credit('ci', 'svc1', 30, 'issued', 'oct5')] });
    await expect(setJobBillTo('oct5', 'co', 'this')).rejects.toThrow(/issued account credit/);
    expect(fake.db.jobs.find(j => j.id === 'oct5').bill_to_client_id).toBeNull();
  });
});

describe('revertJobToPreCompletion / hardDeleteJob with Bill-To', () => {
  const completed = (id, date, extra = {}) => job(id, date, { job_status: 'Completed', payment_status: 'Paid', ...extra });
  const bal = cid => fake.db.client_credits.filter(c => c.client_id === cid).reduce((t, c) => t + c.amount, 0);

  it('unwinds a credit deficit on the company ledger (billing client), leaving the service client alone', async () => {
    // j1 (company-billed) overpaid -> $30 issued to the company; j2 (company-billed) spent it.
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [completed('j1', '2026-10-05', { bill_to_client_id: 'co' }), completed('j2', '2026-10-06', { bill_to_client_id: 'co' })],
      client_credits: [
        credit('i1', 'co', 30, 'issued', 'j1'), credit('a2', 'co', -30, 'applied', 'j2'),
        credit('k1', 'svc1', 55, 'issued', 'old'),
      ],
      payments: [{ id: 'pay2', business_id: 'biz-1', job_id: 'j2', client_id: 'co', amount: 30, payment_method: 'Credit', is_void: false }],
    });
    await revertJobToPreCompletion('j1');
    expect(fake.db.client_credits.some(c => c.job_id === 'j1')).toBe(false);
    expect(bal('co')).toBeGreaterThanOrEqual(0); // deficit unwound by moving j2's credit back
    expect(bal('svc1')).toBe(55);
    expect(fake.db.payments.find(p => p.id === 'pay2').is_void).toBe(true);
  });

  it('unwinds on the ledger the issued row was written to, even if the billing client changed since', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [completed('j1', '2026-10-05', { bill_to_client_id: 'co' }), completed('j2', '2026-10-06')],
      client_credits: [credit('i1', 'svc1', 30, 'issued', 'j1'), credit('a2', 'svc1', -30, 'applied', 'j2')],
      payments: [{ id: 'pay2', business_id: 'biz-1', job_id: 'j2', client_id: 'svc1', amount: 30, payment_method: 'Credit', is_void: false }],
    });
    await revertJobToPreCompletion('j1');
    expect(bal('svc1')).toBeGreaterThanOrEqual(0);
    expect(fake.db.payments.find(p => p.id === 'pay2').is_void).toBe(true);
  });

  it('A5: keeps an unsent period invoice Draft and recomputes its total from the jobs left', async () => {
    fake = createFakeSupabase({
      businesses: [{ ...BIZ, tax_enabled: true }],
      jobs: [completed('j1', '2026-10-05', { bill_to_client_id: 'co' }), completed('j2', '2026-10-06', { bill_to_client_id: 'co' })],
      invoices: [inv('p1', { client_id: 'co', kind: 'period', status: 'Draft', total_amount: 226 })],
      invoice_jobs: [link('p1', 'j1'), link('p1', 'j2')],
    });
    await revertJobToPreCompletion('j1');
    const p = fake.db.invoices.find(i => i.id === 'p1');
    expect(p.status).toBe('Draft');
    expect(p.total_amount).toBe(113); // 100 + 13% HST, business-aware
    expect(fake.db.invoice_jobs.map(l => l.job_id)).toEqual(['j2']);
  });

  it('B1: an EMAILED period invoice (status still Draft, job stamped invoice_sent_at/receipt_sent_at) is locked', async () => {
    for (const stamp of [{ invoice_sent_at: '2026-11-01T10:00:00Z' }, { receipt_sent_at: '2026-11-02T10:00:00Z' }]) {
      fake = createFakeSupabase({
        businesses: [BIZ],
        clients: [{ id: 'co', business_id: 'biz-1', company_name: 'Acme Ltd' }],
        jobs: [completed('j1', '2026-10-05', { bill_to_client_id: 'co', ...stamp }), completed('j2', '2026-10-06', { bill_to_client_id: 'co' })],
        invoices: [inv('p1', { client_id: 'co', kind: 'period', status: 'Draft', period_start: '2026-10-01', invoice_number: '2026-900' })],
        invoice_jobs: [link('p1', 'j1'), link('p1', 'j2')],
      });
      // the lock applies to every job on the invoice, not just the stamped one
      for (const jobId of ['j1', 'j2']) {
        await expect(revertJobToPreCompletion(jobId)).rejects.toThrow(/Acme Ltd's October 2026 invoice.*already been sent.*Remove it from that invoice first/);
        await expect(hardDeleteJob(jobId)).rejects.toThrow(/already been sent/);
      }
      expect(fake.db.jobs).toHaveLength(2);
      expect(fake.db.invoice_jobs).toHaveLength(2);
      expect(fake.writes).toHaveLength(0);
    }
  });

  it('A5: refuses to revert or delete a job on a sent/paid period invoice, changing nothing', async () => {
    for (const status of ['Sent', 'Paid']) {
      fake = createFakeSupabase({
        businesses: [BIZ],
        jobs: [completed('j1', '2026-10-05', { bill_to_client_id: 'co' })],
        invoices: [inv('p1', { client_id: 'co', kind: 'period', status })],
        invoice_jobs: [link('p1', 'j1')],
      });
      await expect(revertJobToPreCompletion('j1')).rejects.toThrow(/already/);
      await expect(hardDeleteJob('j1')).rejects.toThrow(/already/);
      expect(fake.db.jobs).toHaveLength(1);
      expect(fake.db.invoice_jobs).toHaveLength(1);
      expect(fake.writes).toHaveLength(0);
    }
  });

  it('A5: hardDeleteJob recalculates the invoice it leaves (and voids an emptied one)', async () => {
    fake = createFakeSupabase({
      businesses: [{ ...BIZ, tax_enabled: true }],
      jobs: [completed('j1', '2026-10-05', { bill_to_client_id: 'co' }), completed('j2', '2026-10-06', { bill_to_client_id: 'co' })],
      invoices: [inv('p1', { client_id: 'co', kind: 'period', status: 'Draft', total_amount: 226 })],
      invoice_jobs: [link('p1', 'j1'), link('p1', 'j2')],
    });
    await hardDeleteJob('j1');
    expect(fake.db.invoices.find(i => i.id === 'p1').total_amount).toBe(113);
    await hardDeleteJob('j2');
    expect(fake.db.invoices.find(i => i.id === 'p1').status).toBe('Void');
  });
});
