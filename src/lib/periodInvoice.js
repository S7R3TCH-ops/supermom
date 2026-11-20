// Pure helpers for company "period" invoices (v0.13.122). Shared by the month
// invoice sheet, invoicesRepo, the web invoice view, the PDF and the email, so
// every surface builds the one combined line the same way. Plain JS so api/ can
// import it.

import { computeJobFinancials } from './financialMath.js';
import { billingClientId, addDaysToDateStr } from './billTo.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'YYYY-MM' → { start: 'YYYY-MM-01', end: 'YYYY-MM-<last>' }; null if malformed. */
export function monthBounds(monthStr) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthStr ?? ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  const start = `${m[1]}-${m[2]}-01`;
  const end = addDaysToDateStr(
    new Date(Date.UTC(y, mo, 1)).toISOString().split('T')[0], -1,
  );
  return { start, end };
}

/** The month before `todayStr` (YYYY-MM-DD) as 'YYYY-MM'. */
export function lastMonthStr(todayStr) {
  const [y, m] = todayStr.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** 'YYYY-MM' (or any date string starting with it) → 'October 2026'. */
export function monthLabel(monthOrDate) {
  const m = /^(\d{4})-(\d{2})/.exec(String(monthOrDate ?? ''));
  if (!m || !MONTHS[Number(m[2]) - 1]) return '';
  return `${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

/**
 * Sorts the candidate jobs for one company + month into the buckets the sheet shows.
 *
 * jobs          - job rows for the business (any client); filtered here.
 * onPeriodJobIds- Set of job ids already linked to a non-void period invoice.
 * today         - 'YYYY-MM-DD' (Toronto), decides "past-date jobs still Scheduled".
 *
 * Returns:
 *   billable     - Completed jobs billed to the company in the month, not yet on a period invoice
 *   notWrappedUp - past-date jobs in the month still Scheduled (won't be billed until Complete)
 *   markedPaid   - billable jobs whose payment_status is Paid/Partial (needs Sandra's call)
 *   zeroDollar   - billable jobs whose total is $0 (likely a missing rate)
 * Cancelled, deleted, other-client and already-on-a-period-invoice jobs never appear.
 */
export function selectPeriodJobs({ jobs, companyId, start, end, onPeriodJobIds = new Set(), today, business = null }) {
  const inScope = (jobs ?? []).filter(j =>
    j && !j.deleted_at &&
    billingClientId(j) === companyId &&
    j.scheduled_date >= start && j.scheduled_date <= end &&
    !onPeriodJobIds.has(j.id));

  const byDate = (a, b) => (a.scheduled_date < b.scheduled_date ? -1 : a.scheduled_date > b.scheduled_date ? 1 : 0);
  const billable = inScope.filter(j => j.job_status === 'Completed').sort(byDate);
  const notWrappedUp = inScope
    .filter(j => j.job_status === 'Scheduled' && today && j.scheduled_date < today)
    .sort(byDate);
  const markedPaid = billable.filter(j => j.payment_status === 'Paid' || j.payment_status === 'Partial');
  const zeroDollar = billable.filter(j => computeJobFinancials(j, business).total <= 0.005);
  return { billable, notWrappedUp, markedPaid, zeroDollar };
}

/**
 * "Oct 5, 13, 19, 26" - month shown when it changes ("Oct 28, Nov 4, 9").
 * Takes YYYY-MM-DD strings; de-duplicates and sorts.
 */
export function formatServiceDayList(dates) {
  const days = [...new Set((dates ?? []).map(d => String(d ?? '').slice(0, 10)))]
    .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && MONTHS_SHORT[Number(d.slice(5, 7)) - 1])
    .sort();
  let prevMonth = null;
  return days.map(d => {
    const mo = d.slice(0, 7);
    const day = String(parseInt(d.slice(8, 10), 10));
    const out = mo === prevMonth ? day : `${MONTHS_SHORT[Number(d.slice(5, 7)) - 1]} ${day}`;
    prevMonth = mo;
    return out;
  }).join(', ');
}

/**
 * The single combined line + totals of a period invoice.
 *   subtotal = sum of each job's pre-tax amount (base + extras)
 *   hst      = sum of each job's own tax (per-job tax_enabled overrides hold)
 *   total    = subtotal + hst  (equals recalcInvoiceTotal's per-job sum, to the cent)
 */
export function buildPeriodLine({ periodStart, jobs, business = null }) {
  const list = (jobs ?? []).filter(Boolean);
  let subtotalCents = 0;
  let hstCents = 0;
  for (const j of list) {
    const f = computeJobFinancials(j, business);
    subtotalCents += Math.round((f.subtotal + f.additionalTotal) * 100);
    hstCents += Math.round(f.taxAmount * 100);
  }
  const names = [...new Set(list.map(j => (j.service_name || '').trim()).filter(Boolean))];
  const service = names.length === 1 ? names[0] : 'Home services';
  const month = monthLabel(periodStart);
  const dates = [...new Set(list.map(j => j.scheduled_date).filter(Boolean))].sort();
  return {
    description: month ? `${service}, ${month}` : service,
    subtotal: subtotalCents / 100,
    hst: hstCents / 100,
    total: (subtotalCents + hstCents) / 100,
    dates,
    datesText: formatServiceDayList(dates),
    count: list.length,
  };
}

/** Email/web/PDF all treat these invoices the same way. */
export function isPeriodInvoice(invoice) {
  return invoice?.kind === 'period';
}
