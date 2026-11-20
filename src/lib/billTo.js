// Bill-To helpers (v0.13.122). Plain JS so both the browser bundle and the
// Vercel functions in api/ can import this one source of truth.
//
// A job's "billing client" is whoever owes the money: jobs.bill_to_client_id when
// set (a company), otherwise the service client (jobs.client_id). Work, schedule
// and notes always stay with the service client.

/** The client who owes for this job. Accepts raw rows or display jobs (`raw`). */
export function billingClientId(job) {
  if (!job) return null;
  const j = job.raw && typeof job.raw === 'object' ? job.raw : job;
  return j.bill_to_client_id ?? j.client_id ?? null;
}

/** True when the job is billed to someone other than its service client. */
export function isBilledElsewhere(job) {
  if (!job) return false;
  const j = job.raw && typeof job.raw === 'object' ? job.raw : job;
  return !!j.bill_to_client_id && j.bill_to_client_id !== j.client_id;
}

/** DB value for a bill-to pick: same-as-client or empty is stored as NULL. */
export function normalizeBillTo(billToClientId, clientId) {
  if (!billToClientId || billToClientId === clientId) return null;
  return billToClientId;
}

/**
 * PostgREST `or` filter for "jobs this client owes for": their own jobs with no
 * bill-to, plus any job billed to them.
 */
export function billedToFilter(clientId) {
  const id = safeFilterId(clientId);
  return `and(client_id.eq.${id},bill_to_client_id.is.null),bill_to_client_id.eq.${id}`;
}

/** Same idea, for "jobs this client was served on OR is billed for" (client or bill-to is them). */
export function servedOrBilledFilter(clientId) {
  const id = safeFilterId(clientId);
  return `client_id.eq.${id},bill_to_client_id.eq.${id}`;
}

/**
 * An id is interpolated into a PostgREST `or()` string, where `,` `(` `)` `.` are syntax.
 * Real ids are UUIDs; anything with filter syntax in it is refused instead of interpolated.
 */
export function safeFilterId(id) {
  const s = String(id ?? '');
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('Invalid client id.');
  return s;
}

/** Calendar-date math on YYYY-MM-DD strings (UTC, so no DST drift). */
export function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().split('T')[0];
}

/** Net 15 on company period invoices. */
export const PERIOD_INVOICE_TERMS_DAYS = 15;

export function periodInvoiceDueDate(invoiceDate) {
  return addDaysToDateStr(invoiceDate, PERIOD_INVOICE_TERMS_DAYS);
}

/**
 * Why a job's Bill To can't be changed, or null when it can.
 *
 * Scheduled jobs (and cancelled ones, which bill nothing) are always editable. A
 * Completed job is editable only while it hasn't been sent to anyone: not on a
 * period invoice, its per-job invoice never emailed (invoice_sent_at and
 * receipt_sent_at null on every job it carries), not paid with account credit, and has not
 * issued overpay credit (that credit sits on the old billing client's ledger).
 * A per-job invoice that merely shows Paid does NOT block (those are often just
 * "marked Paid to track it" and the move is what fixes them).
 *
 * invoice     - the job's linked invoice row ({ kind, status }) or null
 * invoiceJobs - every job on that invoice (needs invoice_sent_at / receipt_sent_at)
 */
export function billToChangeBlocker({ job, invoice = null, invoiceJobs = [], hasCreditPayment = false, hasIssuedCredit = false }) {
  if (!job || job.job_status !== 'Completed') return null;
  const live = invoice && invoice.status !== 'Void' ? invoice : null;
  if (live?.kind === 'period') return 'it is already on a period invoice';
  if (live && (invoiceJobs ?? []).some(j => j?.invoice_sent_at || j?.receipt_sent_at)) {
    return 'its invoice was already emailed';
  }
  if (hasCreditPayment) return 'it was paid with account credit';
  if (hasIssuedCredit) return 'it overpaid and issued account credit';
  return null;
}
