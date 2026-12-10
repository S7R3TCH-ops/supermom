import { describe, it, expect } from 'vitest';
import { toDisplayJob } from '../data/selectors';
import {
  getPeriodRange, filterByPeriod, computeChartBuckets, buildRevenueItems,
  buildWorkerCostItems, computeProfit, computeWorkersOwed, buildJobsCsvRows,
} from './financeSummary';

const NOW = new Date(2026, 11, 16, 12); // Wed Dec 16, 2026

const helper = (worker_id, pay, paid = false, extra = {}) => ({ worker_id, name: `Helper ${worker_id}`, person_type: 'staff', pay, paid, ...extra });

// A job row the way jobsRepo hands it over, through the same toDisplayJob the page uses.
const mkJob = (date, over = {}) => {
  const workers = over.workers ?? [];
  return toDisplayJob({
    id: `job-${date}`, client_id: 'c1', service_name: 'Clean', pricing_type: 'Flat', flat_rate: 100,
    job_status: 'Completed', payment_status: 'Paid', scheduled_date: date, scheduled_at: `${date}T12:00:00`,
    worker_name: workers[0]?.name ?? null, worker_pay: workers[0]?.pay ?? null, worker_paid: workers[0]?.paid ?? false,
    ...over, workers,
  }, { c1: { name: 'Test Client' } });
};
const expense = (expense_date, amount) => ({ expense_date, amount });

// What the page does for a period.
const profitFor = (period, jobs, expenses = []) => {
  const range = getPeriodRange(period, NOW);
  const done = filterByPeriod(jobs, range, 'scheduled_at').filter(j => j.status === 'Completed');
  return computeProfit(buildRevenueItems(done), filterByPeriod(expenses, range, 'expense_date'), buildWorkerCostItems(done));
};

describe('Profit', () => {
  it('is revenue minus expenses minus helper pay, with extra costs in and HST out', () => {
    const jobs = [mkJob('2026-12-10', {
      tax_enabled: true, additional_costs_json: [{ amount: 20, description: 'Supplies' }], workers: [helper('a', 40)],
    })];
    expect(profitFor('Month', jobs, [expense('2026-12-11', '15.50')]))
      .toEqual({ revenue: 120, expenses: 15.5, workerCosts: 40, profit: 64.5 });
  });

  it('uses the actual hours on an hourly job', () => {
    expect(profitFor('Month', [mkJob('2026-12-10', { pricing_type: 'Hourly', flat_rate: 50, estimated_hours: 2, actual_duration: 3 })]).profit).toBe(150);
  });

  it('takes helper pay off whether or not the helper has been paid', () => {
    const at = paid => profitFor('Month', [mkJob('2026-12-10', { workers: [helper('a', 40, paid)] })]).profit;
    expect([at(true), at(false)]).toEqual([60, 60]);
  });

  it('does not change with "I\'m going too"', () => {
    const at = owner_attending => profitFor('Month', [mkJob('2026-12-10', { owner_attending, workers: [helper('a', 40)] })]).profit;
    expect([at(true), at(false), at(null)]).toEqual([60, 60, 60]);
  });

  it('takes off every helper on a job, and reads empty or zero pay as nothing', () => {
    const jobs = [mkJob('2026-12-10', { workers: [helper('a', 40), helper('b', '25.25')] }), mkJob('2026-12-11', { workers: [helper('a', null)] }), mkJob('2026-12-12', { workers: [helper('a', 0)] })];
    expect(profitFor('Month', jobs)).toEqual({ revenue: 300, expenses: 0, workerCosts: 65.25, profit: 234.75 });
  });

  it('counts completed jobs only', () => {
    const jobs = ['Scheduled', 'Cancelled'].map(job_status => mkJob('2026-12-10', { job_status, workers: [helper('a', 40)] }));
    expect(profitFor('Month', jobs).profit).toBe(0);
  });

  it('counts unpaid jobs too', () => {
    expect(profitFor('Month', [mkJob('2026-12-10', { payment_status: 'Unpaid' })]).profit).toBe(100);
  });

  it('goes negative when costs are higher than revenue', () => {
    expect(profitFor('Month', [], [expense('2026-12-11', 30)]).profit).toBe(-30);
  });

  it('counts only the selected period', () => {
    const jobs = ['2026-12-14', '2026-12-20', '2026-12-21', '2026-12-01', '2026-11-30', '2026-01-01', '2025-12-31'].map(d => mkJob(d, { workers: [helper('a', 40)] }));
    const expenses = [expense('2026-12-14', 10), expense('2026-12-13', 10), expense('2026-11-30', 10), expense('2025-12-31', 10)];
    expect(['Week', 'Month', 'Year', 'All'].map(p => profitFor(p, jobs, expenses).profit)).toEqual([
      2 * 60 - 10, 4 * 60 - 20, 6 * 60 - 30, 7 * 60 - 40,
    ]);
  });
});

describe('chart', () => {
  const jobs = ['2026-12-14', '2026-12-16', '2026-12-30', '2026-03-05'].map(d => mkJob(d, { additional_costs_json: [{ amount: 5 }], workers: [helper('a', 40)] }));
  const expenses = [expense('2026-12-15', 10), expense('2026-12-31', 7), expense('2026-04-01', 3)];

  it.each(['Week', 'Month', 'Year', 'All'])('%s adds up to the Profit card', period => {
    const range = getPeriodRange(period, NOW);
    const buckets = computeChartBuckets(period, filterByPeriod(jobs, range, 'scheduled_at'), filterByPeriod(expenses, range, 'expense_date'), NOW);
    const sum = key => buckets.reduce((s, b) => s + b[key], 0);
    const card = profitFor(period, jobs, expenses);
    expect(card.workerCosts).toBeGreaterThan(0);
    expect(sum('revenue')).toBeCloseTo(card.revenue, 5);
    expect(sum('expenses')).toBeCloseTo(card.expenses + card.workerCosts, 5);
    expect(sum('workerCosts')).toBeCloseTo(card.workerCosts, 5);
  });

  it('puts helper pay on the day of the job', () => {
    const buckets = computeChartBuckets('Week', [mkJob('2026-12-16', { workers: [helper('a', 40)] })], [expense('2026-12-16', 10)], NOW);
    expect(buckets.map(b => b.expenses)).toEqual([0, 0, 50, 0, 0, 0, 0]);
  });
});

describe('pay still owed to helpers', () => {
  it('adds up completed jobs not marked paid, per helper, biggest first, from any date', () => {
    const jobs = [
      mkJob('2026-12-10', { workers: [helper('a', 40)] }),
      mkJob('2025-06-01', { workers: [helper('a', '30.50')] }),
      mkJob('2026-12-11', { workers: [helper('a', 99, true), helper('b', 100)] }),
      mkJob('2026-12-12', { job_status: 'Scheduled', workers: [helper('a', 500)] }),
      mkJob('2026-12-13', { job_status: 'Cancelled', workers: [helper('a', 500)] }),
    ];
    expect(computeWorkersOwed(jobs).map(w => [w.worker_id, w.owed, w.jobs])).toEqual([['b', 100, 1], ['a', 70.5, 2]]);
  });

  it('is owed even when the client has not paid', () => {
    expect(computeWorkersOwed([mkJob('2026-12-10', { payment_status: 'Unpaid', workers: [helper('a', 40)] })])[0].owed).toBe(40);
  });

  it('keeps two helpers with the same name apart', () => {
    expect(computeWorkersOwed([mkJob('2026-12-10', { workers: [helper('a', 40, false, { name: 'Sam' }), helper('b', 10, false, { name: 'Sam' })] })])).toHaveLength(2);
  });

  it('points out a job with no pay amount instead of dropping it', () => {
    const [w] = computeWorkersOwed([mkJob('2026-12-10', { workers: [helper('a', null)] })]);
    expect([w.owed, w.jobs, w.noPayDates]).toEqual([0, 0, ['2026-12-10T12:00:00']]);
  });

  it('lists nobody when everyone is paid, pay is zero, or jobs have not loaded', () => {
    expect(computeWorkersOwed([mkJob('2026-12-10', { workers: [helper('a', 40, true)] }), mkJob('2026-12-11', { workers: [helper('a', 0)] })])).toEqual([]);
    expect(computeWorkersOwed(null)).toEqual([]);
  });
});

describe('tax CSV', () => {
  const asObjects = jobs => {
    const [header, ...rows] = buildJobsCsvRows(jobs, 'Helper');
    rows.forEach(r => expect(r).toHaveLength(header.length));
    return rows.map(r => Object.fromEntries(header.map((h, i) => [h, r[i]])));
  };
  const cents = v => Math.round(Number(v) * 100);

  it('shows extra costs in their own column', () => {
    const [row] = asObjects([mkJob('2026-12-10', { tax_enabled: true, additional_costs_json: [{ amount: 20 }, { amount: 5 }], workers: [helper('a', 40)] })]);
    expect(row).toMatchObject({
      Date: '2026-12-10', Client: 'Test Client', Subtotal: '100.00', 'Extra Costs': '25.00', HST: '16.25', Total: '141.25',
      Helper: 'Helper a', 'Helper Pay': '40.00', 'Helper Paid': 'No',
    });
  });

  it('shows 0.00 extra costs and leaves the helper columns blank when there are none', () => {
    expect(asObjects([mkJob('2026-12-10')])[0]).toMatchObject({ Subtotal: '100.00', 'Extra Costs': '0.00', HST: '0.00', Total: '100.00', Helper: '', 'Helper Pay': '', 'Helper Paid': '' });
  });

  it('adds up to the cent on every row, however the amounts round', () => {
    const jobs = [];
    for (let m = 1; m <= 300; m++) {
      jobs.push(mkJob('2026-12-10', { pricing_type: 'Hourly', flat_rate: 47.35, actual_duration: m / 60, tax_enabled: m % 2 === 0, additional_costs_json: [{ amount: m * 0.333 }] }));
    }
    asObjects(jobs).forEach((r, i) => {
      expect(cents(r.Subtotal) + cents(r['Extra Costs']) + cents(r.HST)).toBe(cents(r.Total));
      expect(r.Total).toBe(jobs[i].total.toFixed(2));
    });
  });
});
