// Pure helpers for company "period" invoices (v0.13.122). Shared by the month
// invoice sheet, invoicesRepo, the web invoice view, the PDF and the email, so
// every surface builds the one combined line the same way. Plain JS so api/ can
// import it.

import { computeJobFinancials } from './financialMath.js';
import { addDaysToDateStr } from './billTo.js';
import { streetLine } from './address.js';

// Loose row shapes: these helpers take raw Supabase job/client rows.
type Row = Record<string, any>;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'YYYY-MM' → { start: 'YYYY-MM-01', end: 'YYYY-MM-<last>' }; null if malformed. */
export function monthBounds(monthStr: string | null | undefined): { start: string; end: string } | null {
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
export function lastMonthStr(todayStr: string): string {
  const [y, m] = todayStr.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** 'YYYY-MM' (or any date string starting with it) → 'October 2026'. */
export function monthLabel(monthOrDate: string | null | undefined): string {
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
 * Only jobs explicitly billed TO the company (bill_to_client_id) qualify: the company's own jobs
 * (client_id = company, no bill-to) keep their normal per-job invoices, which may already be emailed.
 * Cancelled, deleted, other-client and already-on-a-period-invoice jobs never appear.
 */
export function selectPeriodJobs({ jobs, companyId, start, end, onPeriodJobIds = new Set<string>(), today, business = null }: {
  jobs: Row[] | null | undefined; companyId: string; start: string; end: string;
  onPeriodJobIds?: Set<string>; today?: string; business?: Row | null;
}) {
  const inScope = (jobs ?? []).filter(j =>
    j && !j.deleted_at &&
    j.bill_to_client_id === companyId &&
    j.scheduled_date >= start && j.scheduled_date <= end &&
    !onPeriodJobIds.has(j.id));

  const byDate = (a: Row, b: Row) => (a.scheduled_date < b.scheduled_date ? -1 : a.scheduled_date > b.scheduled_date ? 1 : 0);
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
export function formatServiceDayList(dates: (string | null | undefined)[] | null | undefined): string {
  const days = [...new Set((dates ?? []).map(d => String(d ?? '').slice(0, 10)))]
    .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && MONTHS_SHORT[Number(d.slice(5, 7)) - 1])
    .sort();
  let prevMonth: string | null = null;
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
 * Cents are taken per job from the job's TOTAL (the same number recalcInvoiceTotal and the
 * balances use): totalCents = round(total*100), pretaxCents = round((subtotal+extras)*100),
 * hstCents = totalCents - pretaxCents. So subtotal + hst == total == the stored invoice total
 * to the cent (rounding pre-tax and tax separately can differ by a cent, e.g. 0.5h x $35 + 13%).
 *   subtotal = sum of each job's pre-tax amount (base + extras)
 *   hst      = sum of each job's tax (per-job tax_enabled overrides hold), as the rounding remainder
 *   total    = sum of each job's cent-rounded total
 */
export function buildPeriodLine({ periodStart, jobs, business = null }: { periodStart?: string | null; jobs: Row[] | null | undefined; business?: Row | null }) {
  const list = (jobs ?? []).filter(Boolean);
  let subtotalCents = 0;
  let totalCents = 0;
  for (const j of list) {
    const f = computeJobFinancials(j, business);
    subtotalCents += Math.round((f.subtotal + f.additionalTotal) * 100);
    totalCents += Math.round(f.total * 100);
  }
  const hstCents = totalCents - subtotalCents;
  const names = [...new Set(list.map(j => (j.service_name || '').trim()).filter(Boolean))];
  const service = names.length === 1 ? names[0] : 'Home services';
  const month = monthLabel(periodStart);
  const dates = [...new Set(list.map(j => j.scheduled_date).filter(Boolean))].sort();
  return {
    description: month ? `${service}, ${month}` : service,
    subtotal: subtotalCents / 100,
    hst: hstCents / 100,
    total: totalCents / 100,
    dates,
    datesText: formatServiceDayList(dates),
    count: list.length,
  };
}

/**
 * The "Issued to" block (web view, PDF): a company shows ONLY the company name (never the
 * contact person); everyone else shows first + last name as before. The street line carries
 * the unit / apt. Shared so the PDF and web invoice render identically.
 */
export function invoiceIssuedTo(client: Row | null | undefined) {
  const c = client || {};
  const company = String(c.company_name ?? '').trim();
  const name = company || `${c.first_name || ''} ${c.last_name || ''}`.trim();
  const city = [[c.city, c.province].filter(Boolean).join(', '), c.postal_code].filter(Boolean).join(' ');
  return { name, street: streetLine(c.street, c.unit_number), city, phone: c.phone || '', email: c.email || '' };
}

/** Name used in the PDF filename: the company, else the client's last name. */
export function invoiceFileLabel(client: Row | null | undefined): string {
  return String(client?.company_name ?? '').trim() || client?.last_name || 'Client';
}

/** Email/web/PDF all treat these invoices the same way. */
export function isPeriodInvoice(invoice: Row | null | undefined): boolean {
  return invoice?.kind === 'period';
}
