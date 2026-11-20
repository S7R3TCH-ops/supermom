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
  return `and(client_id.eq.${clientId},bill_to_client_id.is.null),bill_to_client_id.eq.${clientId}`;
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
