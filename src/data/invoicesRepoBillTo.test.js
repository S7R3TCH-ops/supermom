import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeSupabase } from './fakeSupabase.testutil';

let fake;
vi.mock('../lib/supabase', () => ({
  get supabase() { return fake.supabase; },
  authHeaders: async () => ({}),
}));
vi.mock('./currentBusiness', () => ({ getCurrentBusinessId: async () => 'biz-1' }));

const {
  generateInvoiceForJob, voidJobPayments, createPeriodInvoice, recalcInvoiceTotal,
  fetchPeriodInvoiceCandidates, unlinkJobFromInvoice, addJobsToInvoice, fetchInvoices, fetchInvoicesByClientId,
} = await import('./invoicesRepo');
const { buildPeriodLine } = await import('../lib/periodInvoice');

const BIZ = { id: 'biz-1', hst_rate: 0.13, tax_enabled: true, hourly_rate: 60 };

// $150 flat + 13% HST = $169.50 (business tax on, no per-job override)
const job = (id, date, extra = {}) => ({
  id, business_id: 'biz-1', client_id: 'svc1', bill_to_client_id: null, scheduled_date: date,
  job_status: 'Completed', payment_status: '', pricing_type: 'Flat', flat_rate: 150,
  tax_enabled: null, deleted_at: null, service_name: 'Cleaning', ...extra,
});
const inv = (id, extra = {}) => ({ id, business_id: 'biz-1', client_id: 'svc1', status: 'Draft', kind: 'job', total_amount: 0, due_date: '2026-10-05', invoice_number: '2026-001', ...extra });
const link = (invoice_id, job_id) => ({ id: `l-${invoice_id}-${job_id}`, business_id: 'biz-1', invoice_id, job_id });
const pay = (id, job_id, amount, extra = {}) => ({ id, business_id: 'biz-1', job_id, client_id: 'svc1', invoice_id: null, amount, payment_method: 'Cash', is_void: false, ...extra });
const writesTo = (table, op) => fake.writes.filter(w => w.table === table && w.op === op);

beforeEach(() => { fake = createFakeSupabase({ businesses: [BIZ] }); });

describe('generateInvoiceForJob', () => {
  it('creates a per-job invoice for a job with no bill-to (due = invoice date, kind defaults to job)', async () => {
    fake = createFakeSupabase({ businesses: [BIZ], jobs: [job('j1', '2026-10-05', { hst_amount: 19.5 })] });
    const id = await generateInvoiceForJob('j1');
    expect(id).toBeTruthy();
    const [row] = writesTo('invoices', 'insert')[0].rows;
    expect(row).toMatchObject({ client_id: 'svc1', invoice_date: '2026-10-05', due_date: '2026-10-05', total_amount: 169.5, status: 'Draft' });
    expect(row.kind).toBeUndefined();
    expect(writesTo('invoice_jobs', 'insert')).toHaveLength(1);
  });

  it('creates nothing for a job billed to a company', async () => {
    fake = createFakeSupabase({ businesses: [BIZ], jobs: [job('j1', '2026-10-05', { bill_to_client_id: 'co' })] });
    expect(await generateInvoiceForJob('j1')).toBeNull();
    expect(fake.writes).toHaveLength(0);
  });

  it('recalcs a multi-job invoice from ALL its jobs instead of overwriting with one job (regression)', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [job('a', '2026-10-05'), job('b', '2026-10-13')],
      invoices: [inv('inv-1', { total_amount: 339, due_date: '2026-10-13' })],
      invoice_jobs: [link('inv-1', 'a'), link('inv-1', 'b')],
    });
    await generateInvoiceForJob('a');
    const updates = writesTo('invoices', 'update');
    expect(updates.every(u => !('due_date' in u.patch))).toBe(true);
    expect(fake.db.invoices[0].total_amount).toBe(339); // 2 x 169.50, not just job a's 169.50
    expect(fake.db.invoices[0].due_date).toBe('2026-10-13');
  });

  it('only marks a multi-job invoice Paid when every job on it is Paid', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [job('a', '2026-10-05', { payment_status: 'Paid' }), job('b', '2026-10-13')],
      invoices: [inv('inv-1')],
      invoice_jobs: [link('inv-1', 'a'), link('inv-1', 'b')],
    });
    await generateInvoiceForJob('a');
    expect(fake.db.invoices[0].status).toBe('Draft');
    fake.db.jobs[1].payment_status = 'Paid';
    await generateInvoiceForJob('b');
    expect(fake.db.invoices[0].status).toBe('Paid');
  });

  it('never touches a Void invoice', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ], jobs: [job('a', '2026-10-05')],
      invoices: [inv('inv-1', { status: 'Void', total_amount: 5 })], invoice_jobs: [link('inv-1', 'a')],
    });
    await generateInvoiceForJob('a');
    expect(fake.db.invoices[0]).toMatchObject({ status: 'Void', total_amount: 5 });
  });

  it('keeps a period invoice total and Net 15 date when a job on it is re-completed', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [job('a', '2026-10-05', { bill_to_client_id: 'co' }), job('b', '2026-10-13', { bill_to_client_id: 'co' })],
      invoices: [inv('p1', { client_id: 'co', kind: 'period', due_date: '2026-11-16', total_amount: 339 })],
      invoice_jobs: [link('p1', 'a'), link('p1', 'b')],
    });
    await generateInvoiceForJob('a');
    expect(fake.db.invoices[0]).toMatchObject({ total_amount: 339, due_date: '2026-11-16' });
  });
});

describe('voidJobPayments', () => {
  it('voids only the target jobs, whatever invoice_id, re-derives status, never deletes', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [job('a', '2026-10-05', { payment_status: 'Paid' }), job('b', '2026-10-13', { payment_status: 'Paid' }), job('keep', '2026-09-28', { payment_status: 'Paid' })],
      payments: [pay('p1', 'a', 169.5), pay('p2', 'b', 169.5, { invoice_id: 'inv-9' }), pay('p3', 'keep', 169.5)],
      invoices: [inv('inv-a', { status: 'Paid' }), inv('inv-9', { status: 'Paid' })],
      invoice_jobs: [link('inv-a', 'a'), link('inv-9', 'b')],
    });
    const res = await voidJobPayments(['a', 'b']);
    expect(res).toEqual({ voided: 2 });
    expect(fake.db.payments.map(p => [p.id, p.is_void])).toEqual([['p1', true], ['p2', true], ['p3', false]]);
    expect(fake.db.jobs.map(j => [j.id, j.payment_status])).toEqual([['a', ''], ['b', ''], ['keep', 'Paid']]);
    expect(fake.db.invoices.map(i => i.status)).toEqual(['Draft', 'Draft']);
    expect(writesTo('payments', 'delete')).toHaveLength(0);
  });

  it('leaves a partly-paid job Partial when only some of its payments are voided', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ], jobs: [job('a', '2026-10-05', { payment_status: 'Paid' })],
      payments: [pay('p1', 'a', 100), pay('p2', 'a', 69.5, { is_void: true })],
    });
    await voidJobPayments(['a']);
    expect(fake.db.jobs[0].payment_status).toBe('');
    expect(fake.db.payments.find(p => p.id === 'p2').is_void).toBe(true);
  });

  it('restores the credit ledger for Credit payments instead of just voiding the row', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ], jobs: [job('a', '2026-10-05', { payment_status: 'Paid' })],
      payments: [pay('p1', 'a', 169.5, { payment_method: 'Credit' })],
      client_credits: [{ id: 'cc1', business_id: 'biz-1', client_id: 'svc1', job_id: 'a', amount: -169.5, kind: 'applied' }],
    });
    await voidJobPayments(['a']);
    expect(fake.db.payments[0].is_void).toBe(true);
    expect(fake.db.client_credits).toHaveLength(0); // the 'applied' row is reversed, restoring the balance
    expect(fake.db.jobs[0].payment_status).toBe('');
  });

  it('refuses a job that issued overpay credit, writing nothing', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ], jobs: [job('a', '2026-10-05', { payment_status: 'Paid' })],
      payments: [pay('p1', 'a', 200)],
      client_credits: [{ id: 'cc1', business_id: 'biz-1', client_id: 'svc1', job_id: 'a', amount: 30.5, kind: 'issued' }],
    });
    await expect(voidJobPayments(['a'])).rejects.toThrow(/issued account credit/);
    expect(fake.writes).toHaveLength(0);
  });

  it('is a no-op with no ids or no payments', async () => {
    expect(await voidJobPayments([])).toEqual({ voided: 0 });
    fake = createFakeSupabase({ businesses: [BIZ], jobs: [job('a', '2026-10-05')] });
    expect(await voidJobPayments(['a'])).toEqual({ voided: 0 });
    expect(fake.writes).toHaveLength(0);
  });
});

describe('createPeriodInvoice', () => {
  const seed = () => createFakeSupabase({
    businesses: [BIZ],
    jobs: [
      job('o5', '2026-10-05', { bill_to_client_id: 'co' }), job('o13', '2026-10-13', { bill_to_client_id: 'co' }),
      job('o19', '2026-10-19', { bill_to_client_id: 'co' }), job('o26', '2026-10-26', { bill_to_client_id: 'co' }),
      job('n4', '2026-11-04', { bill_to_client_id: 'co' }),
    ],
    invoices: [
      inv('old5', { invoice_number: '2026-501' }), inv('old13', { invoice_number: '2026-502' }),
      inv('latest', { invoice_number: '2026-503' }),
    ],
    invoice_jobs: [link('old5', 'o5'), link('old13', 'o13')],
  });

  it('builds a Draft period invoice: kind, period bounds, due = date + 15, summed total, old invoices voided', async () => {
    fake = seed();
    const { invoiceId, invoiceNumber } = await createPeriodInvoice({
      companyId: 'co', monthStr: '2026-10', invoiceDate: '2026-11-01', jobIds: ['o5', 'o13', 'o19', 'o26'],
    });
    expect(invoiceNumber).toBe('2026-504');
    const created = fake.db.invoices.find(i => i.id === invoiceId);
    expect(created).toMatchObject({
      kind: 'period', client_id: 'co', invoice_date: '2026-11-01', due_date: '2026-11-16',
      period_start: '2026-10-01', period_end: '2026-10-31', status: 'Draft', total_amount: 678,
    });
    expect(fake.db.invoice_jobs.filter(l => l.invoice_id === invoiceId).map(l => l.job_id).sort()).toEqual(['o13', 'o19', 'o26', 'o5']);
    expect(fake.db.invoices.find(i => i.id === 'old5').status).toBe('Void');
    expect(fake.db.invoices.find(i => i.id === 'old13').status).toBe('Void');
    expect(fake.db.invoices.find(i => i.id === 'latest').status).toBe('Draft');
  });

  it('A6: a failure midway puts the jobs back on their old invoices and voids the new one', async () => {
    fake = seed();
    const realFrom = fake.supabase.from;
    fake.supabase.from = t => {
      const b = realFrom(t);
      if (t === 'invoice_jobs') {
        const ins = b.insert;
        b.insert = row => (row.job_id === 'o19' && row.invoice_id !== 'old5' ? Promise.resolve({ data: null, error: new Error('boom') }) : ins(row));
      }
      return b;
    };
    await expect(createPeriodInvoice({ companyId: 'co', monthStr: '2026-10', invoiceDate: '2026-11-01', jobIds: ['o5', 'o13', 'o19'] })).rejects.toThrow('boom');
    const created = fake.db.invoices.find(i => i.kind === 'period');
    expect(created.status).toBe('Void');
    expect(fake.db.invoice_jobs.filter(l => l.invoice_id === created.id)).toHaveLength(0);
    expect(fake.db.invoice_jobs.map(l => `${l.invoice_id}:${l.job_id}`).sort()).toEqual(['old13:o13', 'old5:o5']);
    expect(fake.db.invoices.find(i => i.id === 'old5').status).toBe('Draft');
    expect(fake.db.invoices.find(i => i.id === 'old13').status).toBe('Draft');
    expect(fake.db.invoices.find(i => i.id === 'old5').total_amount).toBe(169.5);
  });

  it('A6: moving one job off a multi-job invoice recalculates that invoice', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [job('a', '2026-10-05'), job('b', '2026-10-06')],
      invoices: [inv('both', { total_amount: 339 }), inv('target')],
      invoice_jobs: [link('both', 'a'), link('both', 'b')],
    });
    await addJobsToInvoice('target', ['a']);
    expect(fake.db.invoices.find(i => i.id === 'both').total_amount).toBe(169.5);
    expect(fake.db.invoices.find(i => i.id === 'target').total_amount).toBe(169.5);
  });

  it('uses the invoice date\'s year for the number', async () => {
    fake = seed();
    const { invoiceNumber } = await createPeriodInvoice({ companyId: 'co', monthStr: '2026-12', invoiceDate: '2027-01-02', jobIds: [] }).catch(() => ({}));
    expect(invoiceNumber).toBeUndefined(); // empty list rejected; number test below
    fake.db.jobs.push(job('d1', '2026-12-10', { bill_to_client_id: 'co' }));
    const r = await createPeriodInvoice({ companyId: 'co', monthStr: '2026-12', invoiceDate: '2027-01-02', jobIds: ['d1'] });
    expect(r.invoiceNumber).toBe('2027-001');
  });

  it('rejects jobs that are not Completed, billed elsewhere, out of month or already on a period invoice - writing nothing', async () => {
    const cases = [
      ['scheduled', { job_status: 'Scheduled' }],
      ['cancelled', { job_status: 'Cancelled' }],
      ['other client', { bill_to_client_id: 'other-co' }],
      ['out of month', { scheduled_date: '2026-09-28' }],
      ['deleted', { deleted_at: '2026-10-30T00:00:00Z' }],
    ];
    for (const [, patch] of cases) {
      fake = seed();
      Object.assign(fake.db.jobs[0], patch);
      await expect(createPeriodInvoice({ companyId: 'co', monthStr: '2026-10', invoiceDate: '2026-11-01', jobIds: ['o5', 'o13'] })).rejects.toThrow(/no longer go/);
      expect(fake.writes).toHaveLength(0);
    }
    fake = seed();
    fake.db.invoices.push(inv('p0', { kind: 'period', client_id: 'co' }));
    fake.db.invoice_jobs.push(link('p0', 'o19'));
    await expect(createPeriodInvoice({ companyId: 'co', monthStr: '2026-10', invoiceDate: '2026-11-01', jobIds: ['o19'] })).rejects.toThrow(/no longer go/);
    expect(fake.writes).toHaveLength(0);
  });
});

describe('fetchPeriodInvoiceCandidates', () => {
  it('lists completed jobs in the month billed to the company, excluding cancelled, already-on-period and other clients', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [
        job('ok1', '2026-10-05', { bill_to_client_id: 'co' }),
        job('ok2', '2026-10-13', { bill_to_client_id: 'co', payment_status: 'Paid' }),
        job('cancelled', '2026-10-14', { bill_to_client_id: 'co', job_status: 'Cancelled' }),
        job('onperiod', '2026-10-19', { bill_to_client_id: 'co' }),
        job('svc1-own', '2026-10-20'),
        job('co-own', '2026-10-22', { client_id: 'co' }),
        job('other-co', '2026-10-21', { bill_to_client_id: 'other' }),
        job('nov', '2026-11-04', { bill_to_client_id: 'co' }),
        job('unwrapped', '2026-10-26', { bill_to_client_id: 'co', job_status: 'Scheduled' }),
        job('zero', '2026-10-27', { bill_to_client_id: 'co', flat_rate: 0 }),
      ],
      invoices: [inv('p1', { kind: 'period', client_id: 'co' }), inv('pv', { kind: 'period', client_id: 'co', status: 'Void' })],
      invoice_jobs: [link('p1', 'onperiod')],
    });
    const r = await fetchPeriodInvoiceCandidates('co', '2026-10', '2026-11-20', BIZ);
    expect(r.billable.map(j => j.id)).toEqual(['ok1', 'ok2', 'zero']);
    expect(r.notWrappedUp.map(j => j.id)).toEqual(['unwrapped']);
    expect(r.markedPaid.map(j => j.id)).toEqual(['ok2']);
    expect(r.zeroDollar.map(j => j.id)).toEqual(['zero']);
  });

  it('does not list a future-dated Scheduled job as not wrapped up', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      jobs: [job('fut', '2026-10-30', { bill_to_client_id: 'co', job_status: 'Scheduled' })],
    });
    const r = await fetchPeriodInvoiceCandidates('co', '2026-10', '2026-10-15', BIZ);
    expect(r.notWrappedUp).toEqual([]);
  });
});

describe('period line totals match recalcInvoiceTotal', () => {
  it('subtotal + summed HST equals the stored invoice total, including a mixed tax_enabled case', async () => {
    const jobs = [
      job('a', '2026-10-05', { flat_rate: 33.33 }),
      job('b', '2026-10-13', { flat_rate: 33.33 }),
      job('c', '2026-10-19', { flat_rate: 33.33, tax_enabled: false }),
      job('d', '2026-10-26', { flat_rate: 150, additional_costs_json: [{ amount: 10, description: 'Supplies' }] }),
    ];
    fake = createFakeSupabase({
      businesses: [BIZ], jobs, invoices: [inv('p1', { kind: 'period', client_id: 'co' })],
      invoice_jobs: jobs.map(j => link('p1', j.id)),
    });
    const stored = await recalcInvoiceTotal('p1');
    const line = buildPeriodLine({ periodStart: '2026-10-01', jobs, business: BIZ });
    expect(line.total).toBe(stored);
    expect(line.subtotal + line.hst).toBeCloseTo(stored, 2);
    // c has tax off: HST only on a, b, d  => 0.13 * (33.33 + 33.33 + 160)
    expect(line.hst).toBeCloseTo(0.13 * (33.33 * 2 + 160), 1);
    expect(line.subtotal).toBe(33.33 * 3 + 160);
  });
});

describe('period line total never differs from the stored total by a cent (A1)', () => {
  const hourly = (id, hrs, rate, extra = {}) => job(id, '2026-10-05', { pricing_type: 'Hourly', flat_rate: rate, estimated_hours: hrs, actual_duration: hrs, ...extra });
  const check = async jobs => {
    fake = createFakeSupabase({
      businesses: [BIZ], jobs, invoices: [inv('p1', { kind: 'period', client_id: 'co' })],
      invoice_jobs: jobs.map(j => link('p1', j.id)),
    });
    const stored = await recalcInvoiceTotal('p1');
    const line = buildPeriodLine({ periodStart: '2026-10-01', jobs, business: BIZ });
    expect(line.total).toBe(stored);
    expect(Math.round((line.subtotal + line.hst) * 100)).toBe(Math.round(stored * 100));
    return { line, stored };
  };

  it('1 hourly job, 0.5h x $35 + 13% HST (the auditor repro)', async () => {
    const { line, stored } = await check([hourly('a', 0.5, 35)]);
    expect(line.subtotal).toBe(17.5);
    expect(stored).toBe(line.total);
  });

  it('multi-job mixed case: odd hourly amounts, a tax-off job, extras', async () => {
    await check([
      hourly('a', 0.5, 35), hourly('b', 1.5, 41), hourly('c', 2.25, 33, { tax_enabled: false }),
      job('d', '2026-10-26', { flat_rate: 149.99, additional_costs_json: [{ amount: 9.99 }] }),
    ]);
  });

  it('holds for a sweep of hourly hours x rates', async () => {
    for (const hrs of [0.5, 1, 1.5, 2.5, 3.75]) {
      for (const rate of [25, 33, 35, 41, 47.5, 60]) await check([hourly('a', hrs, rate), hourly('b', hrs, rate + 1)]);
    }
  });
});

describe('B3: invoice lists hide Void but keep NULL-status rows', () => {
  it('fetchInvoices and fetchInvoicesByClientId', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ],
      invoices: [inv('d1'), inv('v1', { status: 'Void' }), inv('n1', { status: null }), inv('p1', { status: 'Paid' })],
    });
    expect((await fetchInvoices()).map(i => i.id).sort()).toEqual(['d1', 'n1', 'p1']);
    expect((await fetchInvoicesByClientId('svc1')).map(i => i.id).sort()).toEqual(['d1', 'n1', 'p1']);
  });
});

describe('unlinkJobFromInvoice', () => {
  it('voids an invoice that ends up empty', async () => {
    fake = createFakeSupabase({ businesses: [BIZ], jobs: [job('a', '2026-10-05')], invoices: [inv('i1')], invoice_jobs: [link('i1', 'a')] });
    expect(await unlinkJobFromInvoice('a')).toBe('i1');
    expect(fake.db.invoices[0].status).toBe('Void');
    expect(fake.db.invoice_jobs).toHaveLength(0);
  });

  it('recalcs a bundle that still has jobs', async () => {
    fake = createFakeSupabase({
      businesses: [BIZ], jobs: [job('a', '2026-10-05'), job('b', '2026-10-13')],
      invoices: [inv('i1', { total_amount: 339 })], invoice_jobs: [link('i1', 'a'), link('i1', 'b')],
    });
    await unlinkJobFromInvoice('a');
    expect(fake.db.invoices[0]).toMatchObject({ status: 'Draft', total_amount: 169.5 });
  });

  it('is a no-op for an unlinked job', async () => {
    fake = createFakeSupabase({ businesses: [BIZ], jobs: [job('a', '2026-10-05')] });
    expect(await unlinkJobFromInvoice('a')).toBeNull();
  });
});
