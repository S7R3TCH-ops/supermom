// Render smoke test for the invoice PDF builder (api/_lib/invoicePdf.ts).
// This pipeline has 500'd in prod twice — every structural change to the
// document tree gets verified by an actual renderToBuffer() run, not by eye.
// The logo is a data URI so the render is hermetic (no network fetch).
import { Buffer } from 'node:buffer';
import { describe, it, expect } from 'vitest';
import { buildInvoicePdfBuffer } from '../../api/_lib/invoicePdf';
import { inflateSync } from 'node:zlib';
import { describeJobCalc } from './invoiceBalances';
import { computeJobFinancials } from './financialMath';

// 1x1 transparent PNG
const LOGO_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';


// Text shown in a rendered PDF (react-pdf writes standard-font text as hex strings in flate streams).
function pdfText(buf) {
  const raw = buf.toString('latin1');
  const out = [];
  let i = 0;
  while (true) {
    const st = raw.indexOf('stream', i);
    if (st < 0) break;
    const en = raw.indexOf('endstream', st);
    let a = st + 6;
    if (raw[a] === '\r') a++;
    if (raw[a] === '\n') a++;
    try {
      const txt = inflateSync(buf.subarray(a, en)).toString('latin1');
      for (const m of txt.matchAll(/\[((?:<[0-9a-fA-F]*>|[^\]])*)\]\s*TJ|<([0-9a-fA-F]+)>\s*Tj/g)) {
        const parts = m[1] ? [...m[1].matchAll(/<([0-9a-fA-F]*)>/g)].map(x => x[1]) : [m[2]];
        out.push(parts.map(h => Buffer.from(h, 'hex').toString('latin1')).join(''));
      }
    } catch { /* not a flate stream */ }
    i = en + 9;
  }
  return out.join('\n');
}

function makeJob(id, date, time, overrides = {}) {
  return {
    id,
    service_name: 'Decluttering', // deliberately the same name on both jobs
    scheduled_date: date,
    scheduled_time: time,
    pricing_type: 'Hourly',
    flat_rate: 50,
    estimated_hours: 3,
    actual_duration: 3,
    subtotal: 150,
    hst_amount: 19.5,
    total_amount: 169.5,
    additional_costs_json: [],
    tax_enabled: true,
    ...overrides,
  };
}

function makeInvoice() {
  const jobA = makeJob('job-a', '2026-07-02', '09:00:00');
  const jobB = makeJob('job-b', '2026-07-09', '13:30:00');
  return {
    id: 'inv-1',
    invoice_number: '2026-042',
    invoice_date: '2026-07-10',
    due_date: '2026-07-24',
    business_id: 'biz-1',
    isPaidInFull: false,
    balanceOwing: 169.5,
    runningTotalOwing: 169.5,
    businesses: {
      name: 'Supermom for Hire',
      hst_number: '777616178 RT0001',
      email: 'sandra@supermomforhire.com',
      phone: '(416) 738-0309',
      city: 'Georgetown',
      province: 'ON',
      tax_enabled: true,
      logo_url: LOGO_DATA_URI,
    },
    clients: {
      first_name: 'Test',
      last_name: 'Client',
      street: '1 Main St',
      city: 'Georgetown',
      province: 'ON',
      postal_code: 'L7G 1A1',
      phone: '(905) 555-0100',
      email: 'client@example.com',
    },
    invoice_jobs: [{ jobs: jobA }, { jobs: jobB }],
    payments: [
      { id: 'pmt-1', job_id: 'job-a', amount: 169.5, payment_date: '2026-07-03', payment_method: 'e-Transfer' },
    ],
    otherOutstanding: [],
    alsoPaid: [],
  };
}

describe('buildInvoicePdfBuffer', () => {
  it('renders a multi-job invoice (same service name, different dates/times) to a real PDF', async () => {
    const buf = await buildInvoicePdfBuffer(makeInvoice());
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30000);

  it('prints the service address only when the per-invoice switch is on', async () => {
    const withLoc = (on) => {
      const invoice = makeInvoice();
      invoice.show_service_address = on;
      invoice.invoice_jobs[0].jobs.service_location = { label: 'Mom house', street: '9 Oak Ave', city: 'Acton', contact_name: 'Zed Contact', contact_phone: '+15555550142' };
      return invoice;
    };
    const off = pdfText(await buildInvoicePdfBuffer(withLoc(false)));
    const on = pdfText(await buildInvoicePdfBuffer(withLoc(true)));
    expect(off).not.toContain('Oak Ave');
    expect(on.toLowerCase()).toContain('service location');
    expect(on).toContain('Oak Ave, Acton'); // (pdf text extraction drops the leading digit)
    expect(on).not.toContain('Mom house'); // the private label never prints
    expect(on).not.toContain('Zed Contact');
  }, 30000);

  it('renders a job with no scheduled_time / no duration without crashing', async () => {
    const invoice = makeInvoice();
    invoice.invoice_jobs = [
      { jobs: makeJob('job-c', '2026-07-05', null, { actual_duration: null, estimated_hours: null }) },
    ];
    invoice.payments = [];
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30000);

  it('renders PAID / PARTIAL line-item badges on an open multi-job invoice', async () => {
    const invoice = makeInvoice();
    invoice.invoiceJobBalances = [
      { job: { id: 'job-a' }, total: 169.5, paid: 169.5, owing: 0 },
      { job: { id: 'job-b' }, total: 169.5, paid: 50, owing: 119.5 },
    ];
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30000);

  it('renders an unpaid invoice with partial payment', async () => {
    const invoice = makeInvoice();
    invoice.isPaidInFull = false;
    invoice.amountPaid = 50;
    invoice.balanceOwing = 289;
    invoice.invoiceJobBalances = [
      { job: { id: 'job-a' }, total: 169.5, paid: 50, owing: 119.5 },
      { job: { id: 'job-b' }, total: 169.5, paid: 0, owing: 169.5 },
    ];
    invoice.payments = [
      { id: 'pmt-partial', job_id: 'job-a', amount: 50, payment_date: '2026-07-03', payment_method: 'e-Transfer' },
    ];
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30000);

  it('renders a paid-in-full receipt with alsoPaid (with scheduled_time)', async () => {
    const invoice = makeInvoice();
    invoice.isPaidInFull = true;
    invoice.balanceOwing = 0;
    invoice.amountPaid = 339;
    invoice.invoiceJobBalances = [
      { job: { id: 'job-a' }, total: 169.5, paid: 169.5, owing: 0 },
      { job: { id: 'job-b' }, total: 169.5, paid: 169.5, owing: 0 },
    ];
    invoice.payments = [
      { id: 'pmt-full', job_id: 'job-a', amount: 339, payment_date: '2026-07-03', payment_method: 'e-Transfer' },
    ];
    const otherJob = {
      id: 'job-other',
      scheduled_date: '2026-07-01',
      scheduled_time: '10:00:00',
      actual_duration: 2,
      pricing_type: 'Hourly',
      flat_rate: 60,
      service_name: 'Deep Clean',
    };
    invoice.alsoPaid = [
      { job: otherJob, total: 120, paid: 120, owing: 0, taxAmount: 0 },
    ];
    expect(describeJobCalc(otherJob, invoice.businesses)).toBe('2.0 hrs × $60.00/hr');
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30000);

  it('renders an invoice with otherOutstanding (with scheduled_time and part-paid)', async () => {
    const invoice = makeInvoice();
    const outJob = {
      id: 'job-out-1',
      scheduled_date: '2026-06-20',
      scheduled_time: '09:00:00',
      actual_duration: 3,
      pricing_type: 'Hourly',
      flat_rate: 50,
      service_name: 'Organizing',
      additional_costs_json: [{ amount: 10, description: 'Bins' }],
    };
    invoice.otherOutstanding = [
      { job: outJob, total: 169.5, paid: 40, owing: 129.5, taxAmount: 19.5 },
    ];
    invoice.runningTotalOwing = 299;
    expect(describeJobCalc(outJob, invoice.businesses)).toBe('3.0 hrs × $50.00/hr + $10.00 extras');
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(1000);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30000);

  // Sandra request 2c7285a6: business street + postal code in the "From" block.
  // Fake address only (public repo). Guards the one-page layout (request 91ddf6f5).
  it('renders the business street + postal code and stays on one page with a few other unpaid jobs', async () => {
    const invoice = makeInvoice();
    invoice.businesses.address = '123 Example Lane';
    invoice.businesses.postal_code = 'A1A 1A1';
    invoice.otherOutstanding = [1, 2, 3].map(n => ({
      job: {
        id: `job-out-${n}`,
        scheduled_date: `2026-06-0${n}`,
        scheduled_time: '09:00:00',
        actual_duration: 2,
        pricing_type: 'Hourly',
        flat_rate: 50,
        service_name: 'Organizing',
      },
      total: 113, paid: 0, owing: 113, taxAmount: 13,
    }));
    invoice.runningTotalOwing = 169.5 + 339;
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const pageCounts = [...buf.toString('latin1').matchAll(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/g)].map(m => Number(m[1]));
    expect(pageCounts).toEqual([1]);
  }, 30000);
  // Bill-To (v0.13.122): a company period invoice is ONE combined line, whatever the job count.
  it('renders a company period invoice (4 jobs, one line, mixed tax) on one page', async () => {
    const jobs = [
      makeJob('p1', '2026-10-05', '09:00:00', { pricing_type: 'Flat', flat_rate: 150, hst_amount: 19.5 }),
      makeJob('p2', '2026-10-13', '09:00:00', { pricing_type: 'Flat', flat_rate: 150 }),
      makeJob('p3', '2026-10-19', '09:00:00', { pricing_type: 'Flat', flat_rate: 150, tax_enabled: false }),
      makeJob('p4', '2026-10-26', '09:00:00', { pricing_type: 'Flat', flat_rate: 150, additional_costs_json: [{ amount: 10, description: 'Supplies' }] }),
    ];
    const invoice = makeInvoice();
    Object.assign(invoice, {
      kind: 'period', period_start: '2026-10-01', period_end: '2026-10-31',
      invoice_date: '2026-11-01', due_date: '2026-11-16', payments: [], balanceOwing: 700,
      invoice_jobs: jobs.map(j => ({ job_id: j.id, jobs: j })),
    });
    invoice.clients = { first_name: 'Sam', last_name: 'Contact', company_name: 'Example Co', unit_number: '4', street: '9 Sample Rd', city: 'Georgetown', province: 'ON', postal_code: 'L7G 2B2', email: 'billing@example.test' };
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const pageCounts = [...buf.toString('latin1').matchAll(/\/Type\s*\/Pages[\s\S]*?\/Count\s+(\d+)/g)].map(m => Number(m[1]));
    expect(pageCounts).toEqual([1]);
  }, 30000);

  it('renders a paid company period receipt', async () => {
    const jobs = [makeJob('p1', '2026-10-05', '09:00:00'), makeJob('p2', '2026-10-13', '09:00:00')];
    const invoice = makeInvoice();
    Object.assign(invoice, {
      kind: 'period', period_start: '2026-10-01', period_end: '2026-10-31', isPaidInFull: true, balanceOwing: 0,
      invoice_jobs: jobs.map(j => ({ job_id: j.id, jobs: j })),
      payments: [{ id: 'pp', job_id: 'p1', amount: 339, payment_date: '2026-11-10', payment_method: 'e-Transfer' }],
    });
    invoice.clients = { first_name: 'Example Co', company_name: 'Example Co', email: 'billing@example.test' };
    const buf = await buildInvoicePdfBuffer(invoice);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30000);
  // Auditor A1: the Invoice Total on a period invoice must equal the stored/balance total to the cent.
  it('period invoice total equals the sum of per-job cent-rounded totals (0.5h x $35 and a mixed case)', async () => {
    const biz = { name: 'Supermom for Hire', tax_enabled: true, hst_rate: 0.13, logo_url: LOGO_DATA_URI };
    const hourly = (id, date, hrs, rate) => makeJob(id, date, '09:00:00', { pricing_type: 'Hourly', flat_rate: rate, estimated_hours: hrs, actual_duration: hrs, tax_enabled: null });
    const cases = [
      [hourly('h1', '2026-10-05', 0.5, 35)],
      [
        hourly('m1', '2026-10-05', 0.5, 35),
        hourly('m2', '2026-10-13', 1.5, 41),
        makeJob('m3', '2026-10-19', '09:00:00', { pricing_type: 'Flat', flat_rate: 149.99, tax_enabled: false }),
      ],
    ];
    for (const jobs of cases) {
      const cents = jobs.reduce((c, j) => c + Math.round(computeJobFinancials(j, biz).total * 100), 0);
      const invoice = makeInvoice();
      Object.assign(invoice, {
        kind: 'period', period_start: '2026-10-01', payments: [], businesses: biz,
        invoice_jobs: jobs.map(j => ({ job_id: j.id, jobs: j })),
      });
      const text = pdfText(await buildInvoicePdfBuffer(invoice));
      expect(text).toContain(`$${(cents / 100).toFixed(2)}`);
    }
  }, 30000);
});


