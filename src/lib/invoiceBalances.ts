import { computeJobFinancials } from './financialMath.js';
import { billedToFilter } from './billTo.js';

/** Non-void payments for a set of jobs. Chunked: long-history clients overflow a URL. */
export async function fetchPaymentsForJobs(supabase, businessId, jobIds, columns = 'id, job_id, amount, payment_date, invoice_id, payment_method, created_at') {
  const ids = [...new Set((jobIds ?? []).filter(Boolean))];
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase.from('payments').select(columns)
      .in('job_id', ids.slice(i, i + 100))
      .eq('business_id', businessId)
      .eq('is_void', false)
      .order('payment_date', { ascending: true });
    if (error) throw error;
    rows.push(...(data ?? []));
  }
  // Each chunk is ordered on its own; re-sort the merge so the order holds across chunks.
  return ids.length > 100
    ? rows.sort((a, b) => String(a.payment_date ?? '').localeCompare(String(b.payment_date ?? '')))
    : rows;
}

const JOB_COLUMNS = 'id, scheduled_date, scheduled_time, service_name, pricing_type, actual_duration, estimated_hours, flat_rate, subtotal, additional_costs_json, additional_cost, additional_cost_notes, tax_enabled, hst_amount, job_status';

/** The invoice's own jobs by id, 100 per request (a long period invoice overflows one URL). */
async function fetchInvoiceJobsById(supabase, businessId, ids) {
  const rows = [];
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase.from('jobs').select(JOB_COLUMNS)
      .in('id', ids.slice(i, i + 100))
      .eq('business_id', businessId)
      .eq('job_status', 'Completed')
      .is('deleted_at', null);
    if (error) throw error;
    rows.push(...(data ?? []));
  }
  return rows;
}

/**
 * Decorates a fetched invoice (with `clients`, `businesses`, `invoice_jobs.jobs` populated)
 * with real payment numbers computed from the `payments` table — the source of truth.
 *
 * Handles multi-job invoices: aggregates amountPaid/balanceOwing/isPaidInFull across
 * all jobs linked via invoice_jobs, not just the first one.
 *
 * Accepts any Supabase client (browser RLS-scoped or server-side service-role) so it
 * can run from both `invoicesRepo.fetchInvoiceById` and `api/invoice.js`.
 */
export async function decorateInvoiceWithBalances(supabase, invoice) {
  const invoiceJobIds = new Set((invoice.invoice_jobs || []).map(ij => ij.job_id));
  const clientId  = invoice.client_id;
  const business  = invoice.businesses || null;

  const empty = {
    amountPaid: 0, balanceOwing: 0, isPaidInFull: false,
    payments: [], otherOutstanding: [], alsoPaid: [],
    runningTotalOwing: 0, totalPaidAllJobs: 0, settlementCount: 0,
    invoiceJobBalances: [], creditRemaining: 0,
  };
  if (!invoiceJobIds.size || !clientId) return { ...invoice, ...empty };

  // Jobs this invoice's client OWES for (billing client = invoice client): their own
  // jobs with no bill-to, plus any job billed to them (a company's period invoice finds
  // the service clients' jobs). The invoice's own jobs are always included too, so a job
  // whose bill-to changed after it was linked can never silently drop off its invoice.
  const [{ data: billedJobs, error: jobsErr }, invoiceOwnJobs, { data: creditRows, error: creditErr }] = await Promise.all([
    supabase.from('jobs').select(JOB_COLUMNS)
      .or(billedToFilter(clientId))
      .eq('business_id', invoice.business_id)
      .eq('job_status', 'Completed')
      .is('deleted_at', null)
      .order('scheduled_date', { ascending: true }),
    fetchInvoiceJobsById(supabase, invoice.business_id, [...invoiceJobIds]),
    supabase.from('client_credits').select('amount')
      .eq('client_id', clientId)
      .eq('business_id', invoice.business_id),
  ]);
  if (jobsErr) throw jobsErr;
  if (creditErr) throw creditErr;
  const jobsById = new Map<string, any>();
  for (const j of [...(billedJobs ?? []), ...invoiceOwnJobs]) jobsById.set(j.id, j);
  const clientJobs = [...jobsById.values()].sort((a, b) =>
    String(a.scheduled_date ?? '').localeCompare(String(b.scheduled_date ?? '')));

  // Payments are looked up by job (not payments.client_id): a company-billed job's
  // payments may be recorded under either client.
  const clientPayments = await fetchPaymentsForJobs(supabase, invoice.business_id, (clientJobs ?? []).map(j => j.id));

  const creditRemaining = Math.round((creditRows ?? []).reduce((s, r) => s + Number(r.amount), 0) * 100) / 100;

  const paidByJobId = {};
  (clientPayments ?? []).forEach(p => {
    paidByJobId[p.job_id] = (paidByJobId[p.job_id] || 0) + Number(p.amount);
  });

  // All payments for invoice-linked jobs — shown in "Payments Received" column
  const payments = (clientPayments ?? []).filter(p => invoiceJobIds.has(p.job_id));

  // Jobs settled together via THIS invoice that are NOT themselves on the invoice
  const alsoPaidJobIds = new Set(
    (clientPayments ?? [])
      .filter(p => p.invoice_id === invoice.id && !invoiceJobIds.has(p.job_id))
      .map(p => p.job_id)
  );
  const settlementCount = (clientPayments ?? []).filter(p => p.invoice_id === invoice.id).length;

  const balances = (clientJobs ?? []).map(j => {
    // Use business param so tax inheritance (NULL → business.tax_enabled) is correct
    const fin = computeJobFinancials(j, business);
    const total = fin.total;
    const paid  = paidByJobId[j.id] || 0;
    return {
      job: j,
      total,
      paid,
      owing: Math.max(0, Math.round((total - paid) * 100) / 100),
      taxAmount: fin.taxAmount,
    };
  });

  // Per-job balances for every job on this invoice
  const invoiceJobBalances = balances.filter(b => invoiceJobIds.has(b.job.id));

  // Aggregate across all linked jobs
  const amountPaid   = Math.round(invoiceJobBalances.reduce((s, b) => s + b.paid,  0) * 100) / 100;
  const balanceOwing = Math.round(invoiceJobBalances.reduce((s, b) => s + b.owing, 0) * 100) / 100;
  const isPaidInFull = invoiceJobBalances.length > 0 &&
    invoiceJobBalances.every(b => b.owing <= 0.01 && b.paid > 0);

  // A period invoice stands alone: its "other outstanding" would pull in the company's
  // not-yet-invoiced jobs, and "pay in full" would settle them too.
  const otherOutstanding = invoice.kind === 'period'
    ? []
    : balances.filter(b => !invoiceJobIds.has(b.job.id) && b.owing > 0.01);

  const paymentsByThisInvoice = {};
  (clientPayments ?? [])
    .filter(p => p.invoice_id === invoice.id && !invoiceJobIds.has(p.job_id))
    .forEach(p => {
      paymentsByThisInvoice[p.job_id] = (paymentsByThisInvoice[p.job_id] || 0) + Number(p.amount);
    });

  const alsoPaid = balances
    .filter(b => alsoPaidJobIds.has(b.job.id))
    .map(b => ({
      job: b.job,
      total: b.total,
      paid: b.paid,
      owing: b.owing,
      taxAmount: b.taxAmount,
      amountApplied: paymentsByThisInvoice[b.job.id] ?? b.total,
    }));

  const runningTotalOwing = Math.round(
    (balanceOwing + otherOutstanding.reduce((sum, b) => sum + b.owing, 0)) * 100
  ) / 100;
  const totalPaidAllJobs = Math.round(
    (invoiceJobBalances.reduce((s, b) => s + b.total, 0) +
     alsoPaid.reduce((sum, b) => sum + b.total, 0)) * 100
  ) / 100;

  return {
    ...invoice,
    amountPaid,
    balanceOwing,
    isPaidInFull,
    payments,
    otherOutstanding,
    alsoPaid,
    runningTotalOwing,
    totalPaidAllJobs,
    settlementCount,
    invoiceJobBalances,
    creditRemaining,
  };
}

/**
 * Per-job payment badge for a line item on a decorated invoice (web view + PDF —
 * both must render it the same way). Only shown while the invoice is still open
 * (a receipt is all-paid by definition) and the job has money against it.
 * Derived from payments via invoiceJobBalances, never from jobs.payment_status.
 *
 * @returns {null | {kind: 'paid'|'partial', paid: number, owing: number}}
 */
export function jobPaymentBadge(invoice, jobId) {
  if (!invoice || invoice.isPaidInFull) return null;
  const b = (invoice.invoiceJobBalances || []).find(x => x.job?.id === jobId);
  if (!b || !(b.paid > 0.009)) return null;
  return { kind: b.owing <= 0.01 ? 'paid' : 'partial', paid: b.paid, owing: b.owing };
}

/**
 * Pure helper for per-job payment badges on decorated invoices.
 * Single source of truth for badge text and kind used by both InvoiceView.jsx and invoicePdf.ts.
 * Returns { kind: 'paid'|'partial', text: string, paid: number, owing: number } or null.
 */
export function getJobPaymentBadge(invoice, jobId) {
  if (!invoice) return null;
  const b = (invoice.invoiceJobBalances || []).find(x => x.job?.id === jobId);
  if (!b || !(b.paid > 0.009)) return null;
  const isFullyPaid = b.owing <= 0.01;
  return {
    kind: isFullyPaid ? 'paid' : 'partial',
    text: isFullyPaid ? 'Paid in full ✓' : `Paid $${b.paid.toFixed(2)} · Owing $${b.owing.toFixed(2)}`,
    paid: b.paid,
    owing: b.owing,
  };
}

/**
 * Describes how a job's subtotal was calculated (pure helper for invoice/receipt views).
 * Hourly: "3.0 hrs × $50.00/hr" (+ " + $10.00 extras" if additionalTotal > 0)
 * Flat: "Flat rate" (+ " + $10.00 extras" if additionalTotal > 0)
 * Prepend service name at call site: `${service} · ${describeJobCalc(job, business)}`
 */
export function describeJobCalc(job, business = null) {
  if (!job) return '';
  const jobToCompute = (job.actual_duration != null && !job.job_status && job.estimated_hours == null)
    ? { ...job, job_status: 'Completed' }
    : job;
  const fin = computeJobFinancials(jobToCompute, business);
  const extras = fin.additionalTotal > 0 ? ` + $${fin.additionalTotal.toFixed(2)} extras` : '';
  if (fin.isHourly) {
    const hours = Number.isFinite(fin.hours) ? fin.hours : 0;
    const rate = Number.isFinite(fin.rate) ? fin.rate : 0;
    return `${hours.toFixed(1)} hrs × $${rate.toFixed(2)}/hr${extras}`;
  }
  return `Flat rate${extras}`;
}

