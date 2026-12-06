import { supabase } from '../lib/supabase';
import { getCurrentBusinessId } from './currentBusiness';
import { computeJobTotal, computeJobFinancials } from '../lib/financialMath';
import { allocatePayment } from '../lib/paymentWaterfall';
import { fetchPaymentsForJobs } from '../lib/invoiceBalances';
import { billingClientId, periodInvoiceDueDate } from '../lib/billTo';
import { monthBounds, selectPeriodJobs } from '../lib/periodInvoice';
import { getJobIssuedCredit, moveCreditBackFromJob } from './creditsRepo';

/**
 * Computes an invoice's due date. In v0.13.100, the due date matches the
 * invoice date (the job's scheduled_date) — net-7 terms removed per Joel.
 */
export function computeInvoiceDueDate(scheduledDate) {
  return scheduledDate;
}

/**
 * Next invoice number in the business's YYYY-NNN sequence for `year`.
 * Period invoices pass the invoice date's year (a backdated invoice must not land
 * in the wrong year); per-job invoices keep using the current year.
 */
export async function nextInvoiceNumber(businessId, year) {
  const { data: lastInvoice } = await supabase
    .from('invoices')
    .select('invoice_number')
    .eq('business_id', businessId)
    .ilike('invoice_number', `${year}-%`)
    .order('invoice_number', { ascending: false })
    .limit(1)
    .maybeSingle();

  let nextNum = 1;
  if (lastInvoice?.invoice_number) {
    const parts = lastInvoice.invoice_number.split('-');
    const lastNum = parseInt(parts[1], 10);
    if (!isNaN(lastNum)) nextNum = lastNum + 1;
  }
  return `${year}-${String(nextNum).padStart(3, '0')}`;
}

/**
 * True when every job linked to the invoice is fully paid (payment_status 'Paid').
 * A multi-job invoice must not read Paid because one of its jobs is.
 */
async function everyLinkedJobPaid(invoiceId, businessId) {
  const { data, error } = await supabase
    .from('invoice_jobs')
    .select('jobs(*)')
    .eq('invoice_id', invoiceId)
    .eq('business_id', businessId);
  if (error) throw error;
  const jobs = (data ?? []).map(l => l.jobs).filter(Boolean);
  return jobs.length > 0 && jobs.every(j => j.payment_status === 'Paid');
}

/**
 * Generates a formal invoice for a job if one doesn't already exist.
 * Links it to the job via invoice_jobs.
 *
 * - Job already on an invoice (any kind): recalc that invoice's total from ALL its
 *   jobs; never overwrite it with this one job's total or move its due date. Void
 *   invoices are left alone. Status goes Paid only when every job on it is Paid.
 * - Job billed to another client (bill-to company): no per-job invoice. The job
 *   waits for a period invoice. Returns null.
 */
export async function generateInvoiceForJob(jobId) {
  const businessId = await getCurrentBusinessId();

  // 1. Check if job already has an invoice
  const { data: existingLink } = await supabase
    .from('invoice_jobs')
    .select('invoice_id')
    .eq('job_id', jobId)
    .eq('business_id', businessId)
    .maybeSingle();

  if (existingLink) {
    const { data: inv, error: invErr } = await supabase
      .from('invoices')
      .select('id, status')
      .eq('id', existingLink.invoice_id)
      .eq('business_id', businessId)
      .maybeSingle();
    if (invErr) throw invErr;
    if (inv?.status === 'Void') return existingLink.invoice_id;

    await recalcInvoiceTotal(existingLink.invoice_id, businessId);
    if (await everyLinkedJobPaid(existingLink.invoice_id, businessId)) {
      const { error: statusErr } = await supabase.from('invoices')
        .update({ status: 'Paid' })
        .eq('id', existingLink.invoice_id)
        .eq('business_id', businessId);
      if (statusErr) throw statusErr;
    }
    return existingLink.invoice_id;
  }

  // 2. Fetch job details
  const { data: job, error: jobErr } = await supabase
    .from('jobs')
    .select('*, clients!jobs_client_id_fkey(*)')
    .eq('id', jobId)
    .eq('business_id', businessId)
    .single();

  if (jobErr) throw jobErr;

  // Billed to a company: it goes on that company's period invoice instead.
  if (billingClientId(job) !== job.client_id) return null;

  // Compute actual total using the central source of truth
  const actualTotal = Math.round(computeJobTotal(job) * 100) / 100;

  // Due date defaults to the invoice date (job scheduled date)
  const dueDate = computeInvoiceDueDate(job.scheduled_date);

  // 3. Generate invoice number (YYYY-XXX)
  const invoiceNumber = await nextInvoiceNumber(businessId, new Date().getFullYear());

  // 4. Create invoice
  const { data: invoice, error: invErr } = await supabase
    .from('invoices')
    .insert({
      business_id: businessId,
      client_id: job.client_id,
      invoice_number: invoiceNumber,
      invoice_date: job.scheduled_date,
      due_date: dueDate,
      total_amount: actualTotal,
      status: job.payment_status === 'Paid' ? 'Paid' : 'Draft',
    })
    .select()
    .single();

  if (invErr) throw invErr;

  // 5. Link job to invoice
  const { error: linkErr } = await supabase
    .from('invoice_jobs')
    .insert({
      business_id: businessId,
      invoice_id: invoice.id,
      job_id: jobId,
    });

  if (linkErr) throw linkErr;

  return invoice.id;
}

/**
 * Fetches an invoice and its associated job(s) and client data, decorated with
 * payment balances.
 *
 * Reads via the service-role JSON endpoint (api/invoice.ts?format=json) rather
 * than the browser anon Supabase client, so the public /i/:id route needs no
 * anon SELECT policies on invoices/clients/businesses/jobs (SEC-1).
 */
export async function fetchInvoiceById(id) {
  const res = await fetch(`/api/invoice?id=${encodeURIComponent(id)}&format=json`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Failed to load invoice (${res.status})`);
  }
  return res.json();
}

export const LAST_ROUND_WINDOW_MS = 10_000;

const torontoToday = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());

/**
 * Records a payment for one or more of a client's outstanding jobs in a single batch,
 * tagging each payment with this invoice's id (payments.invoice_id = invoiceId) so the
 * receipt can later show an "Also Paid for This Client" section.
 *
 * paymentAmount = null pays every selected job in full. A smaller amount is applied
 * oldest-job-first (allocatePayment) — the last job it reaches may end up Partial.
 * Overpayment is rejected here; overpay → client credit only happens via recordPayment.
 *
 * Owing is recomputed fresh from the DB (never trusts a caller-supplied owing), so a
 * full-payment call is idempotent — jobs already settled (owing <= $0.01) are skipped.
 * We do NOT recompute/overwrite any job's subtotal/hst_amount/total_amount here — those
 * are already finalized by recordPayment (single-writer rule, buildFinancialPatch).
 *
 * All payment rows of one call are written in a single insert, so they share a
 * created_at — that's what lets voidInvoiceSettlement undo just the last round.
 *
 * @param {string} invoiceId
 * @param {string} method - 'Cash' | 'e-Transfer'
 * @param {string[]|null} jobIds - allow-list of job ids to settle. null = settle every
 *   outstanding job on the invoice (current job + all "also outstanding").
 * @param {number|null} paymentAmount - dollars to apply; null = full owing of the targets.
 * @returns {Promise<{settled:number, partial:number, amount:number}>}
 */
export async function settleInvoiceOutstanding(invoiceId, method = 'Cash', jobIds = null, paymentAmount = null) {
  const businessId = await getCurrentBusinessId();
  const invoice = await fetchInvoiceById(invoiceId); // fresh balances — recompute at call time

  const candidates = [...(invoice.invoiceJobBalances ?? []), ...(invoice.otherOutstanding ?? [])]
    .filter(b => b.owing > 0.01)
    .map(b => ({ jobId: b.job.id, owing: b.owing, date: b.job.scheduled_date }));

  const allow = jobIds ? new Set(jobIds) : null;
  const targets = candidates.filter(c => !allow || allow.has(c.jobId));
  if (targets.length === 0) return { settled: 0, partial: 0, amount: 0 };

  const allocations = allocatePayment(targets, paymentAmount); // throws on invalid/overpay
  if (allocations.length === 0) return { settled: 0, partial: 0, amount: 0 };

  const payDate = torontoToday();
  const { error: payErr } = await supabase.from('payments').insert(allocations.map(a => ({
    business_id: businessId,
    invoice_id: invoiceId,
    job_id: a.jobId,
    client_id: invoice.client_id,
    amount: a.amount,
    payment_method: method,
    payment_date: payDate,
  })));
  if (payErr) throw payErr;

  // Payments are the source of truth and are already saved. If a status write below
  // fails, flag it so the UI reloads instead of offering a retry that would record
  // the same money twice.
  try {
    await applySettlementStatuses({ businessId, invoiceId, invoice, allocations, method });
  } catch (e) {
    const err = new Error('Payment saved, but updating job/invoice status failed — reload to check.');
    err.paymentRecorded = true;
    err.cause = e;
    throw err;
  }

  const cents = allocations.reduce((s, a) => s + Math.round(a.amount * 100), 0);
  return {
    settled: allocations.filter(a => a.paidInFull).length,
    partial: allocations.filter(a => !a.paidInFull).length,
    amount: cents / 100,
  };
}

/**
 * Job + invoice status writes for a settlement whose payments are already inserted.
 * Batched (.in) so a bundle costs a few round trips, not 2 per job.
 */
async function applySettlementStatuses({ businessId, invoiceId, invoice, allocations, method }) {
  const paidIds = allocations.filter(a => a.paidInFull).map(a => a.jobId);
  const partialIds = allocations.filter(a => !a.paidInFull).map(a => a.jobId);
  for (const [ids, status] of [[paidIds, 'Paid'], [partialIds, 'Partial']]) {
    if (ids.length === 0) continue;
    const { error } = await supabase.from('jobs')
      .update({ payment_status: status, payment_method: method })
      .in('id', ids)
      .eq('business_id', businessId);
    if (error) throw error;
  }

  const paidNow = new Set(paidIds);
  const invoiceJobIds = new Set((invoice.invoiceJobBalances ?? []).map(b => b.job.id));
  const invoicesToPay = [];

  // This invoice is Paid only once every job on it is — from the balances fetched
  // before the settle plus what was just applied. Partial progress is shown from
  // payments, not stored (invoices.status has no 'Partial').
  const current = invoice.invoiceJobBalances ?? [];
  if (current.length > 0 && current.every(b => b.owing <= 0.01 || paidNow.has(b.job.id))) {
    invoicesToPay.push(invoiceId);
  }

  // Bundled jobs from other invoices: flip such an invoice only if none of its
  // still-owing jobs (all of which are in otherOutstanding) is left unpaid.
  const otherOwingIds = (invoice.otherOutstanding ?? []).map(b => b.job.id).filter(id => !invoiceJobIds.has(id));
  const bundledPaid = paidIds.filter(id => !invoiceJobIds.has(id));
  if (bundledPaid.length > 0 && otherOwingIds.length > 0) {
    const { data: links, error: linkErr } = await supabase.from('invoice_jobs')
      .select('job_id, invoice_id')
      .in('job_id', otherOwingIds)
      .eq('business_id', businessId);
    if (linkErr) throw linkErr;
    const jobsByInvoice = new Map();
    for (const l of links ?? []) {
      if (!l.invoice_id || l.invoice_id === invoiceId) continue;
      if (!jobsByInvoice.has(l.invoice_id)) jobsByInvoice.set(l.invoice_id, []);
      jobsByInvoice.get(l.invoice_id).push(l.job_id);
    }
    for (const [otherInvoiceId, jobIds] of jobsByInvoice) {
      if (jobIds.some(id => paidNow.has(id)) && jobIds.every(id => paidNow.has(id))) invoicesToPay.push(otherInvoiceId);
    }
  }

  if (invoicesToPay.length > 0) {
    const { error: flipErr } = await supabase.from('invoices')
      .update({ status: 'Paid' })
      .in('id', invoicesToPay)
      .eq('business_id', businessId);
    if (flipErr) throw flipErr;
  }
}

/**
 * Reverses a settlement recorded via settleInvoiceOutstanding by voiding the payments tagged
 * with this invoice id (soft delete — is_void = true, never a hard delete). Each affected
 * job's payment_status and its own invoice status are re-derived from remaining payments.
 *
 * @param {string} invoiceId
 * @param {string|null} jobId - limit the undo to a single job; null = every job.
 * @param {{lastRoundOnly?: boolean}} [opts] - lastRoundOnly: void only the most recent
 *   settle call's payments (they share one created_at — single insert), not earlier
 *   partial rounds; legacy row-by-row settles are grouped by a 10s window).
 *   Default false = void the whole batch.
 * @returns {Promise<{voided:number}>}
 */
export async function voidInvoiceSettlement(invoiceId, jobId = null, { lastRoundOnly = false } = {}) {
  const businessId = await getCurrentBusinessId();

  let q = supabase.from('payments')
    .select('id, job_id, created_at')
    .eq('invoice_id', invoiceId)
    .eq('business_id', businessId)
    .eq('is_void', false);
  if (jobId) q = q.eq('job_id', jobId);
  const { data: allPays, error: paysErr } = await q;
  if (paysErr) throw paysErr;
  let pays = allPays ?? [];
  if (lastRoundOnly && pays.length > 0) {
    // New settles share one created_at (single insert). Settles recorded before that
    // inserted row-by-row a few hundred ms apart, so treat anything within
    // LAST_ROUND_WINDOW_MS of the newest payment as the same round.
    const ts = p => new Date(p.created_at).getTime();
    const latest = Math.max(...pays.map(ts));
    pays = pays.filter(p => latest - ts(p) <= LAST_ROUND_WINDOW_MS);
  }
  if (pays.length === 0) return { voided: 0 };

  const ids = pays.map(p => p.id);
  const { error: voidErr } = await supabase
    .from('payments')
    .update({ is_void: true })
    .in('id', ids)
    .eq('business_id', businessId);
  if (voidErr) throw voidErr;

  const affectedJobIds = [...new Set(pays.map(p => p.job_id))];
  for (const jid of affectedJobIds) {
    const [{ data: job, error: jobErr }, { data: remaining, error: remainingErr }] = await Promise.all([
      supabase.from('jobs').select('*').eq('id', jid).eq('business_id', businessId).single(),
      supabase.from('payments').select('amount').eq('job_id', jid).eq('business_id', businessId).eq('is_void', false),
    ]);
    if (jobErr) throw jobErr;
    if (remainingErr) throw remainingErr;
    if (!job) continue;
    const paid = (remaining ?? []).reduce((s, p) => s + Number(p.amount), 0);
    const total = Math.round(computeJobTotal(job) * 100) / 100;
    const status = paid >= total - 0.01 && paid > 0 ? 'Paid' : paid > 0 ? 'Partial' : '';
    const { error: statusErr } = await supabase.from('jobs').update({ payment_status: status })
      .eq('id', jid).eq('business_id', businessId);
    if (statusErr) throw statusErr;

    const { data: link, error: linkErr } = await supabase.from('invoice_jobs')
      .select('invoice_id').eq('job_id', jid).eq('business_id', businessId).maybeSingle();
    if (linkErr) throw linkErr;
    // Undo can only make an invoice less paid: a job that is still Paid leaves its
    // invoice alone (on a multi-job invoice the others may still owe).
    if (link?.invoice_id && status !== 'Paid') {
      const { error: flipErr } = await supabase.from('invoices')
        .update({ status: 'Draft' })
        .eq('id', link.invoice_id).eq('business_id', businessId);
      if (flipErr) throw flipErr;
    }
  }

  return { voided: ids.length };
}

/**
 * Links additional jobs to an existing invoice as extra line items.
 *
 * For each job: if it belongs to a different invoice, that link is removed and the
 * old invoice is voided if it becomes empty. The invoice total_amount is recalculated
 * from all linked jobs after the operation.
 *
 * @param {string} invoiceId
 * @param {string[]} extraJobIds - job IDs to add to this invoice
 */
export async function addJobsToInvoice(invoiceId, extraJobIds) {
  if (!extraJobIds?.length) return invoiceId;
  const businessId = await getCurrentBusinessId();

  // Need business data for accurate tax-aware total computation
  const { data: bizData } = await supabase
    .from('businesses').select('*').eq('id', businessId).single();

  for (const jobId of extraJobIds) {
    const { data: existing } = await supabase
      .from('invoice_jobs')
      .select('invoice_id')
      .eq('job_id', jobId)
      .eq('business_id', businessId)
      .maybeSingle();

    if (existing?.invoice_id === invoiceId) continue; // already on this invoice

    if (existing) {
      const { error: unlinkErr } = await supabase.from('invoice_jobs')
        .delete()
        .eq('job_id', jobId)
        .eq('business_id', businessId);
      if (unlinkErr) throw unlinkErr;

      // Void old invoice if it now has no jobs
      const { count, error: countErr } = await supabase
        .from('invoice_jobs')
        .select('id', { count: 'exact', head: true })
        .eq('invoice_id', existing.invoice_id)
        .eq('business_id', businessId);
      if (countErr) throw countErr;

      if ((count ?? 0) === 0) {
        const { error: voidErr } = await supabase.from('invoices')
          .update({ status: 'Void' })
          .eq('id', existing.invoice_id)
          .eq('business_id', businessId);
        if (voidErr) throw voidErr;
      } else {
        // The old invoice keeps its other jobs: its total must drop the job that just left.
        await recalcInvoiceTotal(existing.invoice_id, businessId, bizData);
      }
    }

    const { error: linkErr } = await supabase
      .from('invoice_jobs')
      .insert({ business_id: businessId, invoice_id: invoiceId, job_id: jobId });
    if (linkErr) throw linkErr;
  }

  // Recalculate combined total_amount across all linked jobs
  await recalcInvoiceTotal(invoiceId, businessId, bizData);

  return invoiceId;
}

/**
 * Recomputes an invoice's total_amount from all its linked jobs.
 * Called after any operation that changes what a linked job is worth —
 * adding/removing jobs, or editing a job's money fields (jobDraftPolicy resync).
 */
export async function recalcInvoiceTotal(invoiceId, businessId = null, bizData = null) {
  const bid = businessId ?? await getCurrentBusinessId();
  let biz = bizData;
  if (!biz) {
    const { data, error } = await supabase
      .from('businesses').select('*').eq('id', bid).single();
    if (error) throw error;
    biz = data;
  }

  const { data: allLinks, error: allLinksErr } = await supabase
    .from('invoice_jobs')
    .select('jobs(*)')
    .eq('invoice_id', invoiceId)
    .eq('business_id', bid);
  if (allLinksErr) throw allLinksErr;

  // Each job rounds to cents on its own, so the stored total always equals the sum of
  // the per-job amounts the invoice (and its balances) show.
  const newTotal = (allLinks ?? []).reduce(
    (cents, link) => cents + Math.round(computeJobFinancials(link.jobs, biz).total * 100), 0
  ) / 100;

  const { error: totalErr } = await supabase.from('invoices')
    .update({ total_amount: newTotal })
    .eq('id', invoiceId)
    .eq('business_id', bid);
  if (totalErr) throw totalErr;

  return newTotal;
}

/**
 * Voids every non-void payment on the given jobs, whatever invoice_id they carry
 * (jobs marked Paid just to track them have invoice_id null, which
 * voidInvoiceSettlement cannot reach). Soft only: is_void = true, never a delete.
 *
 * - 'Credit' payments go back through moveCreditBackFromJob so the client's credit
 *   ledger is restored (voiding the row alone would destroy the credit).
 * - A job that issued overpay credit is refused up front (nothing written): reverse
 *   that credit first, otherwise the voided money would leave a phantom credit.
 * - Each job's payment_status is re-derived from what remains; a Paid invoice whose
 *   job is no longer Paid goes back to Draft (same rule as voidInvoiceSettlement).
 *
 * @param {string[]} jobIds
 * @returns {Promise<{voided:number}>}
 */
export async function voidJobPayments(jobIds) {
  const ids = [...new Set((jobIds ?? []).filter(Boolean))];
  if (ids.length === 0) return { voided: 0 };
  const businessId = await getCurrentBusinessId();

  const pays = await fetchPaymentsForJobs(supabase, businessId, ids, 'id, job_id, amount, payment_method');
  if (pays.length === 0) return { voided: 0 };
  const affected = [...new Set(pays.map(p => p.job_id))];

  for (const jid of affected) {
    if (await getJobIssuedCredit(businessId, jid)) {
      throw new Error('A job on this list overpaid and issued account credit. Reverse that credit first, then try again.');
    }
  }

  const creditJobs = new Set(pays.filter(p => p.payment_method === 'Credit').map(p => p.job_id));
  const plainIds = pays.filter(p => p.payment_method !== 'Credit').map(p => p.id);
  if (plainIds.length > 0) {
    const { error: voidErr } = await supabase.from('payments')
      .update({ is_void: true })
      .in('id', plainIds)
      .eq('business_id', businessId);
    if (voidErr) throw voidErr;
  }
  for (const jid of creditJobs) await moveCreditBackFromJob(businessId, null, jid);

  for (const jid of affected) {
    const [{ data: job, error: jobErr }, { data: remaining, error: remainingErr }] = await Promise.all([
      supabase.from('jobs').select('*').eq('id', jid).eq('business_id', businessId).single(),
      supabase.from('payments').select('amount').eq('job_id', jid).eq('business_id', businessId).eq('is_void', false),
    ]);
    if (jobErr) throw jobErr;
    if (remainingErr) throw remainingErr;
    const paid = (remaining ?? []).reduce((sum, p) => sum + Number(p.amount), 0);
    const total = Math.round(computeJobTotal(job) * 100) / 100;
    const status = paid >= total - 0.01 && paid > 0 ? 'Paid' : paid > 0 ? 'Partial' : '';
    const { error: statusErr } = await supabase.from('jobs').update({ payment_status: status })
      .eq('id', jid).eq('business_id', businessId);
    if (statusErr) throw statusErr;

    if (status !== 'Paid') {
      const { data: link, error: linkErr } = await supabase.from('invoice_jobs')
        .select('invoice_id').eq('job_id', jid).eq('business_id', businessId).maybeSingle();
      if (linkErr) throw linkErr;
      if (link?.invoice_id) {
        const { error: flipErr } = await supabase.from('invoices')
          .update({ status: 'Draft' })
          .eq('id', link.invoice_id).eq('business_id', businessId).eq('status', 'Paid');
        if (flipErr) throw flipErr;
      }
    }
  }

  return { voided: pays.length };
}

/**
 * Takes one job off whatever invoice it is on. The invoice is voided if that leaves
 * it empty, otherwise its total is recalculated from the jobs that remain.
 * (Same pattern as addJobsToInvoice's old-invoice handling.)
 */
export async function unlinkJobFromInvoice(jobId) {
  const businessId = await getCurrentBusinessId();
  const { data: link, error: linkErr } = await supabase.from('invoice_jobs')
    .select('invoice_id').eq('job_id', jobId).eq('business_id', businessId).maybeSingle();
  if (linkErr) throw linkErr;
  if (!link) return null;

  const { error: unlinkErr } = await supabase.from('invoice_jobs')
    .delete().eq('job_id', jobId).eq('business_id', businessId);
  if (unlinkErr) throw unlinkErr;

  const { count, error: countErr } = await supabase.from('invoice_jobs')
    .select('id', { count: 'exact', head: true })
    .eq('invoice_id', link.invoice_id).eq('business_id', businessId);
  if (countErr) throw countErr;

  if ((count ?? 0) === 0) {
    const { error: voidErr } = await supabase.from('invoices')
      .update({ status: 'Void' }).eq('id', link.invoice_id).eq('business_id', businessId);
    if (voidErr) throw voidErr;
  } else {
    await recalcInvoiceTotal(link.invoice_id, businessId);
  }
  return link.invoice_id;
}

const PERIOD_JOB_COLUMNS = 'id, client_id, bill_to_client_id, scheduled_date, scheduled_time, service_name, job_status, payment_status, pricing_type, actual_duration, estimated_hours, flat_rate, subtotal, additional_costs_json, additional_cost, additional_cost_notes, tax_enabled, hst_amount, deleted_at';

/** Job ids (from `jobIds`) already sitting on a non-void period invoice. */
async function fetchJobIdsOnPeriodInvoices(jobIds, businessId) {
  const onPeriod = new Set();
  if (!jobIds.length) return onPeriod;
  const { data: links, error: linkErr } = await supabase.from('invoice_jobs')
    .select('job_id, invoice_id').in('job_id', jobIds).eq('business_id', businessId);
  if (linkErr) throw linkErr;
  const invoiceIds = [...new Set((links ?? []).map(l => l.invoice_id))];
  if (!invoiceIds.length) return onPeriod;
  const { data: invs, error: invErr } = await supabase.from('invoices')
    .select('id, kind, status').in('id', invoiceIds).eq('business_id', businessId);
  if (invErr) throw invErr;
  const periodIds = new Set((invs ?? []).filter(i => i.kind === 'period' && i.status !== 'Void').map(i => i.id));
  for (const l of links ?? []) if (periodIds.has(l.invoice_id)) onPeriod.add(l.job_id);
  return onPeriod;
}

/**
 * Everything the "Create invoice for a month" sheet lists for one company + month
 * (see selectPeriodJobs for the buckets). `today` is Toronto 'YYYY-MM-DD'.
 */
export async function fetchPeriodInvoiceCandidates(companyId, monthStr, today, business = null) {
  const bounds = monthBounds(monthStr);
  if (!bounds) throw new Error('Pick a valid month.');
  const businessId = await getCurrentBusinessId();
  const { data: jobs, error } = await supabase.from('jobs')
    .select(PERIOD_JOB_COLUMNS)
    .eq('bill_to_client_id', companyId)
    .eq('business_id', businessId)
    .gte('scheduled_date', bounds.start)
    .lte('scheduled_date', bounds.end)
    .is('deleted_at', null)
    .order('scheduled_date', { ascending: true });
  if (error) throw error;
  const rows = jobs ?? [];
  const onPeriodJobIds = await fetchJobIdsOnPeriodInvoices(rows.map(j => j.id), businessId);
  return { ...bounds, ...selectPeriodJobs({ jobs: rows, companyId, ...bounds, onPeriodJobIds, today, business }) };
}

/**
 * Creates a Draft period invoice for a company: one invoice, the chosen jobs linked
 * (their old per-job invoices are voided once empty, via addJobsToInvoice), total
 * recalculated. Jobs are re-validated here against fresh DB rows: anything not
 * Completed, not billed to the company, outside the month or already on a period
 * invoice aborts the whole call before anything is written.
 *
 * Due date = invoice date + 15 days (Net 15, period invoices only).
 *
 * @param {{companyId:string, monthStr:string, invoiceDate:string, jobIds:string[]}} args
 * @returns {Promise<{invoiceId:string, invoiceNumber:string}>}
 */
export async function createPeriodInvoice({ companyId, monthStr, invoiceDate, jobIds }) {
  const bounds = monthBounds(monthStr);
  if (!bounds) throw new Error('Pick a valid month.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate ?? '')) throw new Error('Pick an invoice date.');
  const ids = [...new Set((jobIds ?? []).filter(Boolean))];
  if (ids.length === 0) throw new Error('Nothing to invoice for that month.');
  const businessId = await getCurrentBusinessId();

  const { data: jobs, error: jobsErr } = await supabase.from('jobs')
    .select(PERIOD_JOB_COLUMNS).in('id', ids).eq('business_id', businessId);
  if (jobsErr) throw jobsErr;
  const byId = new Map((jobs ?? []).map(j => [j.id, j]));
  const onPeriod = await fetchJobIdsOnPeriodInvoices(ids, businessId);
  for (const id of ids) {
    const j = byId.get(id);
    if (!j || j.deleted_at || j.job_status !== 'Completed' || j.bill_to_client_id !== companyId ||
        j.scheduled_date < bounds.start || j.scheduled_date > bounds.end || onPeriod.has(id)) {
      throw new Error('One of the jobs can no longer go on this invoice. Close the sheet and open it again.');
    }
  }

  const invoiceNumber = await nextInvoiceNumber(businessId, Number(invoiceDate.slice(0, 4)));
  const { data: invoice, error: invErr } = await supabase.from('invoices')
    .insert({
      business_id: businessId,
      client_id: companyId,
      invoice_number: invoiceNumber,
      invoice_date: invoiceDate,
      due_date: periodInvoiceDueDate(invoiceDate),
      total_amount: 0,
      status: 'Draft',
      kind: 'period',
      period_start: bounds.start,
      period_end: bounds.end,
    })
    .select()
    .single();
  if (invErr) throw invErr;

  // Remember where each job sat before, so a mid-way failure can put everything back.
  const { data: priorLinks, error: priorErr } = await supabase.from('invoice_jobs')
    .select('invoice_id, job_id').in('job_id', ids).eq('business_id', businessId);
  if (priorErr) {
    await discardFailedPeriodInvoice(invoice.id, businessId, [], []);
    throw priorErr;
  }
  const oldInvoiceIds = [...new Set((priorLinks ?? []).map(l => l.invoice_id))];
  let priorInvoices = [];
  if (oldInvoiceIds.length) {
    const { data: invs, error: invsErr } = await supabase.from('invoices')
      .select('id, status, deleted_at').in('id', oldInvoiceIds).eq('business_id', businessId);
    if (invsErr) {
      await discardFailedPeriodInvoice(invoice.id, businessId, [], []);
      throw invsErr;
    }
    priorInvoices = (invs ?? []).map(i => ({ ...i }));
  }

  try {
    await addJobsToInvoice(invoice.id, ids);
    if (await everyLinkedJobPaid(invoice.id, businessId)) {
      const { error: paidErr } = await supabase.from('invoices')
        .update({ status: 'Paid' }).eq('id', invoice.id).eq('business_id', businessId);
      if (paidErr) throw paidErr;
    }
  } catch (err) {
    // Not atomic server-side: compensate, then surface the original error.
    await discardFailedPeriodInvoice(invoice.id, businessId, priorLinks ?? [], priorInvoices);
    throw err;
  }
  return { invoiceId: invoice.id, invoiceNumber };
}

// Best-effort undo of a half-built period invoice: unlink what moved onto it, put the jobs back
// on their old per-job invoices (restoring those invoices' status and totals), void the new one.
// Cleanup errors are swallowed on purpose; the caller rethrows the original failure.
async function discardFailedPeriodInvoice(invoiceId, businessId, priorLinks, priorInvoices) {
  const step = async fn => { try { await fn(); } catch (e) { console.warn('period invoice cleanup step failed:', e); } };
  await step(async () => {
    await supabase.from('invoice_jobs').delete().eq('invoice_id', invoiceId).eq('business_id', businessId);
  });
  for (const l of priorLinks) {
    await step(async () => {
      const { data: back } = await supabase.from('invoice_jobs').select('id')
        .eq('job_id', l.job_id).eq('business_id', businessId).maybeSingle();
      if (!back) await supabase.from('invoice_jobs').insert({ business_id: businessId, invoice_id: l.invoice_id, job_id: l.job_id });
    });
  }
  for (const inv of priorInvoices) {
    await step(async () => {
      await supabase.from('invoices').update({ status: inv.status, deleted_at: inv.deleted_at ?? null })
        .eq('id', inv.id).eq('business_id', businessId);
      await recalcInvoiceTotal(inv.id, businessId);
    });
  }
  await step(async () => {
    await supabase.from('invoices').update({ status: 'Void', deleted_at: new Date().toISOString() })
      .eq('id', invoiceId).eq('business_id', businessId);
  });
}

/**
 * Fetches all invoices for the current business.
 */
export async function fetchInvoices() {
  const businessId = await getCurrentBusinessId();
  const { data, error } = await supabase
    .from('invoices')
    .select('*, clients(first_name, last_name, company_name)')
    .eq('business_id', businessId)
    .is('deleted_at', null)
    .or('status.is.null,status.neq.Void') // superseded per-job invoices stay in the DB but not in the lists (NULL status kept)
    .order('invoice_date', { ascending: false });

  if (error) throw error;
  return data;
}

/**
 * Fetches all invoices for a specific client.
 */
export async function fetchInvoicesByClientId(clientId) {
  const businessId = await getCurrentBusinessId();
  const { data, error } = await supabase
    .from('invoices')
    .select('*')
    .eq('business_id', businessId)
    .eq('client_id', clientId)
    .is('deleted_at', null)
    .or('status.is.null,status.neq.Void')
    .order('invoice_date', { ascending: false });

  if (error) throw error;
  return data ?? [];
}

/**
 * Per-invoice switch: print the job's service address on this invoice/receipt (default off).
 * Plain business-scoped RLS write on the invoice row; PDF, web page and emailed PDF all read it.
 */
export async function setInvoiceShowServiceAddress(invoiceId, show) {
  const businessId = await getCurrentBusinessId();
  const { data, error } = await supabase
    .from('invoices')
    .update({ show_service_address: !!show })
    .eq('id', invoiceId)
    .eq('business_id', businessId)
    .select('id');
  if (error) throw error;
  if (!data || data.length === 0) throw new Error('Could not change that - no invoice updated');
}
