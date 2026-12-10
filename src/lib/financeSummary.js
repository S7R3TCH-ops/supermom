// The Finance page's sums: periods, Profit, the chart, pay still owed to helpers, the tax CSV.
// Pure functions over display jobs (toDisplayJob) and expense rows; `now` is passed in by tests.

import { computeJobFinancials, computeJobSubtotal } from './financialMath';

// Parse a date value — handles YYYY-MM-DD strings as local dates (not UTC)
export function parseDate(val) {
  if (!val) return null;
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val)) {
    const [y, m, d] = val.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
}

function getMondayOfWeek(date) {
  const d = new Date(date);
  const day = d.getDay(); // 0=Sun
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

export function getPeriodRange(period, now = new Date()) {
  if (period === 'All') return null;
  if (period === 'Week') {
    const start = getMondayOfWeek(now);
    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    end.setHours(23, 59, 59, 999);
    return { start, end };
  }
  if (period === 'Month') {
    return {
      start: new Date(now.getFullYear(), now.getMonth(), 1),
      end: new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999),
    };
  }
  if (period === 'Year') {
    return {
      start: new Date(now.getFullYear(), 0, 1),
      end: new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999),
    };
  }
  return null;
}

export function filterByPeriod(items, range, dateField) {
  if (!range) return items;
  return items.filter(item => {
    const raw = item[dateField] ?? item.raw?.[dateField];
    const d = parseDate(raw);
    if (!d) return false;
    return d >= range.start && d <= range.end;
  });
}

// Chart lines. Expenses include what each job pays its helpers, dated by the job, so
// revenue minus expenses on the chart matches the Profit card.
export function computeChartBuckets(period, completedJobs, expenses, now = new Date()) {
  const workerCostItems = buildWorkerCostItems(completedJobs);
  let buckets = [];

  if (period === 'Week') {
    const monday = getMondayOfWeek(now);
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + i);
      buckets.push({
        label: d.toLocaleDateString('en-US', { weekday: 'narrow' }),
        start: new Date(d.getFullYear(), d.getMonth(), d.getDate()),
        end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1),
      });
    }
  } else if (period === 'Month') {
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    let ws = new Date(monthStart);
    let wn = 1;
    while (ws <= monthEnd) {
      const we = new Date(ws);
      we.setDate(ws.getDate() + 7);
      buckets.push({ label: `Wk${wn}`, start: new Date(ws), end: we });
      ws.setDate(ws.getDate() + 7);
      wn++;
    }
  } else if (period === 'Year') {
    for (let m = 0; m < 12; m++) {
      buckets.push({
        label: new Date(now.getFullYear(), m, 1).toLocaleDateString('en-US', { month: 'short' }),
        start: new Date(now.getFullYear(), m, 1),
        end: new Date(now.getFullYear(), m + 1, 1),
      });
    }
  } else {
    const allDates = [
      ...completedJobs.map(j => parseDate(j.scheduled_at || j.raw?.scheduled_at)),
      ...expenses.map(e => parseDate(e.expense_date || e.created_at)),
    ].filter(Boolean);
    if (allDates.length === 0) return [];
    const minDate = new Date(Math.min(...allDates.map(d => d.getTime())));
    const maxDate = new Date(Math.max(...allDates.map(d => d.getTime())));
    let cur = new Date(minDate.getFullYear(), minDate.getMonth(), 1);
    const stop = new Date(maxDate.getFullYear(), maxDate.getMonth() + 1, 1);
    while (cur < stop) {
      const next = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
      buckets.push({
        label: cur.toLocaleDateString('en-US', { month: 'short' }),
        start: new Date(cur),
        end: next,
      });
      cur = next;
    }
  }

  const sumIn = (b, items, dateOf, amountOf) => items
    .filter(i => { const d = parseDate(dateOf(i)); return d && d >= b.start && d < b.end; })
    .reduce((s, i) => s + amountOf(i), 0);

  return buckets.map(b => {
    const workerCosts = sumIn(b, workerCostItems, w => w.scheduled_at, w => w.amount);
    return {
      label: b.label,
      revenue: sumIn(b, completedJobs, j => j.scheduled_at || j.raw?.scheduled_at, computeJobSubtotal),
      expenses: sumIn(b, expenses, e => e.expense_date || e.created_at, e => Number(e.amount || 0)) + workerCosts,
      workerCosts,
    };
  });
}

/** Completed jobs as revenue lines: labor plus extra costs, never HST. */
export function buildRevenueItems(completedJobs) {
  return completedJobs.map(j => ({
    ...j.raw,
    client_name: j.client_name,
    total: computeJobSubtotal(j),
  }));
}

/**
 * One line per helper on each completed job (job_workers rows), paid or not.
 * A job with two helpers gives two lines.
 */
export function buildWorkerCostItems(completedJobs) {
  return completedJobs.flatMap(j =>
    (j.workers || [])
      .filter(w => Number(w.pay) > 0)
      .map(w => ({
        ...j.raw,
        client_name: j.client_name,
        worker_name: w.name,
        amount: Number(w.pay),
        worker_paid: w.paid ?? false,
        _itemType: 'worker_cost',
      }))
  );
}

/** Profit = revenue (no HST) - expenses - helper pay, whether or not the helper is paid yet. */
export function computeProfit(revenueItems, periodExpenses, workerCostItems) {
  const revenue = revenueItems.reduce((s, j) => s + j.total, 0);
  const expenses = periodExpenses.reduce((s, e) => s + Number(e.amount || 0), 0);
  const workerCosts = workerCostItems.reduce((s, w) => s + w.amount, 0);
  return { revenue, expenses, workerCosts, profit: revenue - expenses - workerCosts };
}

/**
 * What each helper is still owed: completed jobs not marked paid to them. Pass every job,
 * not one period's: a debt doesn't end with the month. A job with no pay amount can't be
 * added up, so its date goes in `noPayDates` rather than being dropped.
 */
export function computeWorkersOwed(allJobs) {
  const byWorker = {};
  (allJobs || []).filter(j => j.status === 'Completed').forEach(j => {
    (j.workers || []).filter(w => !w.paid).forEach(w => {
      const noPay = w.pay == null;
      if (!noPay && !(Number(w.pay) > 0)) return;
      const entry = byWorker[w.worker_id] ??= {
        worker_id: w.worker_id, name: w.name || 'Worker', person_type: w.person_type, owed: 0, jobs: 0, noPayDates: [],
      };
      if (noPay) {
        entry.noPayDates.push(j.scheduled_at);
      } else {
        entry.owed += Number(w.pay);
        entry.jobs += 1;
      }
    });
  });
  return Object.values(byWorker).sort((a, b) => b.owed - a.owed || a.name.localeCompare(b.name));
}

const toCents = n => Math.round(Number(n.toFixed(2)) * 100);

/**
 * Rows for the tax CSV, header first. On every row Subtotal + Extra Costs + HST = Total to
 * the cent: each amount is rounded, and Subtotal takes any leftover cent.
 */
export function buildJobsCsvRows(completedJobs, workerLabel) {
  const header = ['Date', 'Client', 'Service', 'Pricing', 'Duration (hrs)', 'Subtotal', 'Extra Costs', 'HST', 'Total', 'Payment Method', 'Payment Status', workerLabel, `${workerLabel} Pay`, `${workerLabel} Paid`];
  return [header, ...completedJobs.map(j => {
    const f = computeJobFinancials(j);
    const [extra, hst, total] = [f.additionalTotal, f.taxAmount, f.total].map(toCents);
    const money = cents => (cents / 100).toFixed(2);
    return [
      j.raw?.scheduled_date || '',
      j.client_name || '',
      j.raw?.service_name || '',
      j.raw?.pricing_type || '',
      j.raw?.actual_duration ?? j.raw?.estimated_hours ?? '',
      money(total - extra - hst),
      money(extra),
      money(hst),
      money(total),
      j.raw?.payment_method || '',
      j.raw?.payment_status || '',
      j.worker_name || '',
      j.raw?.worker_pay != null ? Number(j.raw.worker_pay).toFixed(2) : '',
      j.raw?.worker_paid ? 'Yes' : (j.raw?.worker_pay != null ? 'No' : ''),
    ];
  })];
}
