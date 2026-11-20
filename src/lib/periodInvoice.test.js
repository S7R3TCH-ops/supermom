import { describe, it, expect } from 'vitest';
import {
  monthBounds, lastMonthStr, monthLabel, selectPeriodJobs, formatServiceDayList, buildPeriodLine, isPeriodInvoice,
  invoiceIssuedTo, invoiceFileLabel,
} from './periodInvoice';

const BIZ = { hst_rate: 0.13, tax_enabled: true };
const job = (id, date, extra = {}) => ({
  id, client_id: 'katie', bill_to_client_id: 'co', scheduled_date: date, job_status: 'Completed',
  payment_status: '', pricing_type: 'Flat', flat_rate: 150, tax_enabled: null, service_name: 'Cleaning', ...extra,
});

describe('month helpers', () => {
  it('monthBounds', () => {
    expect(monthBounds('2026-10')).toEqual({ start: '2026-10-01', end: '2026-10-31' });
    expect(monthBounds('2026-02')).toEqual({ start: '2026-02-01', end: '2026-02-28' });
    expect(monthBounds('2028-02')).toEqual({ start: '2028-02-01', end: '2028-02-29' });
    expect(monthBounds('2026-12')).toEqual({ start: '2026-12-01', end: '2026-12-31' });
    expect(monthBounds('2026-13')).toBeNull();
    expect(monthBounds('nope')).toBeNull();
  });
  it('lastMonthStr rolls the year', () => {
    expect(lastMonthStr('2026-11-20')).toBe('2026-10');
    expect(lastMonthStr('2027-01-05')).toBe('2026-12');
  });
  it('monthLabel', () => {
    expect(monthLabel('2026-10')).toBe('October 2026');
    expect(monthLabel('2026-10-01')).toBe('October 2026');
    expect(monthLabel('')).toBe('');
  });
});

describe('selectPeriodJobs', () => {
  const range = monthBounds('2026-10');
  it('keeps completed jobs billed to the company in the month; drops cancelled, other clients, already-on-period, deleted', () => {
    const jobs = [
      job('ok', '2026-10-05'),
      job('cancelled', '2026-10-06', { job_status: 'Cancelled' }),
      job('other', '2026-10-07', { bill_to_client_id: 'x' }),
      job('onp', '2026-10-08'),
      job('del', '2026-10-09', { deleted_at: 'x' }),
      job('nov', '2026-11-01'),
      job('own', '2026-10-10', { client_id: 'co', bill_to_client_id: null }),
    ];
    const r = selectPeriodJobs({ jobs, companyId: 'co', ...range, onPeriodJobIds: new Set(['onp']), today: '2026-11-20', business: BIZ });
    // the company's OWN job ('own': client_id = company, no bill-to) is not a period-invoice job: it keeps its per-job invoice
    expect(r.billable.map(j => j.id)).toEqual(['ok']);
  });
  it('flags past Scheduled jobs, marked-paid jobs and $0 jobs', () => {
    const jobs = [
      job('paid', '2026-10-05', { payment_status: 'Paid' }),
      job('part', '2026-10-06', { payment_status: 'Partial' }),
      job('zero', '2026-10-07', { flat_rate: 0 }),
      job('past', '2026-10-08', { job_status: 'Scheduled' }),
      job('future', '2026-10-30', { job_status: 'Scheduled' }),
    ];
    const r = selectPeriodJobs({ jobs, companyId: 'co', ...range, today: '2026-10-20', business: BIZ });
    expect(r.markedPaid.map(j => j.id)).toEqual(['paid', 'part']);
    expect(r.zeroDollar.map(j => j.id)).toEqual(['zero']);
    expect(r.notWrappedUp.map(j => j.id)).toEqual(['past']);
  });
});

describe('formatServiceDayList', () => {
  it('lists days, repeating the month only when it changes', () => {
    expect(formatServiceDayList(['2026-10-26', '2026-10-05', '2026-10-13', '2026-10-19'])).toBe('Oct 5, 13, 19, 26');
    expect(formatServiceDayList(['2026-10-28', '2026-11-04', '2026-11-09'])).toBe('Oct 28, Nov 4, 9');
    expect(formatServiceDayList(['2026-10-05', '2026-10-05'])).toBe('Oct 5');
    expect(formatServiceDayList([])).toBe('');
  });
});

describe('buildPeriodLine', () => {
  it('one combined line: service + month, summed amounts, dates list', () => {
    const jobs = ['05', '13', '19', '26'].map(d => job(`j${d}`, `2026-10-${d}`));
    const line = buildPeriodLine({ periodStart: '2026-10-01', jobs, business: BIZ });
    expect(line).toMatchObject({ description: 'Cleaning, October 2026', subtotal: 600, hst: 78, total: 678, count: 4, datesText: 'Oct 5, 13, 19, 26' });
  });
  it('falls back to "Home services" when the jobs mix services', () => {
    const line = buildPeriodLine({ periodStart: '2026-10-01', jobs: [job('a', '2026-10-05'), job('b', '2026-10-06', { service_name: 'Laundry' })], business: BIZ });
    expect(line.description).toBe('Home services, October 2026');
  });
  it('sums HST per job so a tax_enabled=false override holds', () => {
    const line = buildPeriodLine({ periodStart: '2026-10-01', jobs: [job('a', '2026-10-05'), job('b', '2026-10-06', { tax_enabled: false })], business: BIZ });
    expect(line.subtotal).toBe(300);
    expect(line.hst).toBe(19.5);
    expect(line.total).toBe(319.5);
  });
  it('includes extra costs in the pre-tax amount', () => {
    const line = buildPeriodLine({ periodStart: '2026-10-01', jobs: [job('a', '2026-10-05', { additional_costs_json: [{ amount: 10 }] })], business: BIZ });
    expect(line.subtotal).toBe(160);
    expect(line.hst).toBe(20.8);
  });
});

describe('isPeriodInvoice', () => {
  it('only kind=period', () => {
    expect(isPeriodInvoice({ kind: 'period' })).toBe(true);
    expect(isPeriodInvoice({ kind: 'job' })).toBe(false);
    expect(isPeriodInvoice({})).toBe(false);
    expect(isPeriodInvoice(null)).toBe(false);
  });
});

describe('invoiceIssuedTo', () => {
  it('a company shows only the company name, never the contact, with the unit on the street', () => {
    const r = invoiceIssuedTo({ first_name: 'Sam', last_name: 'Roe', company_name: 'Acme Ltd', street: '9 Sample Rd', unit_number: '4', city: 'Georgetown', province: 'ON', postal_code: 'L7G 2B2', email: 'b@example.test' });
    expect(r.name).toBe('Acme Ltd');
    expect(r.street).toBe('4-9 Sample Rd');
    expect(r.city).toBe('Georgetown, ON L7G 2B2');
    expect(r.email).toBe('b@example.test');
  });
  it('an ordinary client is first + last name, unchanged', () => {
    expect(invoiceIssuedTo({ first_name: 'Kate', last_name: 'Doe', street: '1 Main St' })).toMatchObject({ name: 'Kate Doe', street: '1 Main St' });
    expect(invoiceIssuedTo({ first_name: 'Kate' }).name).toBe('Kate');
    expect(invoiceIssuedTo(null).name).toBe('');
  });
  it('invoiceFileLabel prefers the company, then last name, then Client', () => {
    expect(invoiceFileLabel({ company_name: 'Acme Ltd', last_name: 'Roe' })).toBe('Acme Ltd');
    expect(invoiceFileLabel({ last_name: 'Doe' })).toBe('Doe');
    expect(invoiceFileLabel({})).toBe('Client');
  });
});
