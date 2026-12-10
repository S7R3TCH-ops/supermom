// Async data-access layer for jobs.
// Backed by Supabase, queries the existing `jobs` table from supabase_schema.sql.
// scheduled_date (date) + scheduled_time (time) are stored separately — helpers
// here combine them into Toronto-local ISO strings for the UI.

import { supabase, authHeaders } from '../lib/supabase';
import { getCurrentBusinessId } from './currentBusiness';
import { generateInvoiceForJob, unlinkJobFromInvoice, recalcInvoiceTotal } from './invoicesRepo';
import { computeJobFinancials } from '../lib/financialMath';
import { MONEY_FIELDS } from '../lib/jobDraftPolicy';
import { seriesMoneyPatch } from '../lib/seriesEdit';
import { composeTorontoISO as _composeTorontoISO } from '../lib/dateUtils';
import { billingClientId, isBilledElsewhere, billedToFilter, servedOrBilledFilter, normalizeBillTo, billToChangeBlocker } from '../lib/billTo';
import { monthLabel } from '../lib/periodInvoice';
import { normalizeServiceLocation, serviceLocationAddress } from '../lib/serviceLocation';
import { normalizeLocationPhone } from '../lib/serviceLocationPhone';
import { setJobWorkers, markJobWorkerPaid, fetchJobWorkers, fetchJobWorkersForJobs } from './jobWorkersRepo';
import { getClientCreditBalance, getJobIssuedCredit, applyCredit, issueCredit, moveCreditBackFromJob } from './creditsRepo';
import { logClientError } from '../lib/errorTracking';
import { PER_JOB_AI_CONTEXT_KEYS, omitKeys, mergeAiContextForJobSave } from '../lib/jobAiContext';
import { OWNER_PERSON_ID, sharedPeople } from '../lib/jobOwner';
export { composeTorontoISO } from '../lib/dateUtils';

function assertWrote(data, op) {
  const rows = Array.isArray(data) ? data : (data ? [data] : []);
  if (rows.length === 0) throw new Error(`${op} failed — no rows changed (RLS or filter mismatch)`);
}

// Narrow select for list queries — drops ~10 unused columns (review fields, reschedule history,
// legacy rates, cron timestamps). completion_notes included — job cards show it once a job is
// Completed (see JobCard.jsx). fetchJobById keeps * for full detail view.
const SELECT_LIST = [
  'id', 'business_id', 'client_id', 'bill_to_client_id', 'service_id', 'template_id', 'service_name',
  'scheduled_date', 'scheduled_time', 'pricing_type', 'estimated_hours',
  'actual_duration', 'flat_rate', 'tax_enabled', 'hst_rate', 'subtotal', 'hst_amount',
  'additional_cost', 'additional_cost_notes', 'additional_costs_json', 'total_amount',
  'job_status', 'payment_status', 'payment_method', 'job_notes', 'completion_notes', 'photo_links',
  'ai_context', 'deleted_at', 'notes_resolved_at',
  'distance_to_km', 'distance_home_km', 'service_location', 'owner_attending',
].join(', ');

export async function fetchActiveJobs() {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return [];

  const { data, error } = await supabase
    .from('jobs')
    .select(SELECT_LIST)
    .eq('business_id', businessId)
    .is('deleted_at', null)
    .order('scheduled_date', { ascending: true })
    .order('scheduled_time', { ascending: true });
  if (error) throw error;
  return decorateJobsWithWorkers(data ?? [], businessId);
}

export async function fetchJobsByClientId(clientId) {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return [];

  const { data, error } = await supabase
    .from('jobs')
    .select(SELECT_LIST)
    .eq('business_id', businessId)
    // The client's own jobs plus any job billed to them (a company's profile lists the
    // service clients' jobs it pays for). toDisplayClient sorts out which is which.
    .or(servedOrBilledFilter(clientId))
    .is('deleted_at', null)
    .order('scheduled_date', { ascending: false })
    .order('scheduled_time', { ascending: false });
  if (error) throw error;
  return decorateJobsWithWorkers(data ?? [], businessId);
}

export async function searchJobs(q, dateFrom, dateTo) {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return [];
  let query = supabase
    .from('jobs')
    .select(`${SELECT_LIST}, clients!jobs_client_id_fkey(first_name, last_name)`)
    .eq('business_id', businessId)
    .is('deleted_at', null);
  if (q) {
    const safe = q.replace(/[%_,()]/g, ' ').trim();
    if (safe) query = query.or(`service_name.ilike.%${safe}%,job_notes.ilike.%${safe}%`);
  }
  if (dateFrom) query = query.gte('scheduled_date', dateFrom);
  if (dateTo) query = query.lte('scheduled_date', dateTo);
  const { data, error } = await query.order('scheduled_date', { ascending: false });
  if (error) throw error;
  const rows = data ?? [];
  const jwMap = await fetchJobWorkersForJobs(rows.map(j => j.id), businessId);
  return rows.map(j => {
    const c = j.clients;
    const client_name = c ? [c.first_name, c.last_name].filter(Boolean).join(' ') : null;
    const { clients: _dropped, ...rest } = j;
    return { ...decorateJob({ ...rest, workers: jwMap[j.id] || [] }), client_name };
  });
}

// Batch-attaches job_workers to a list of job rows (one query for all of
// them, not N+1) and runs each through decorateJob.
async function decorateJobsWithWorkers(rows, businessId) {
  const jwMap = await fetchJobWorkersForJobs(rows.map(j => j.id), businessId);
  return rows.map(j => decorateJob({ ...j, workers: jwMap[j.id] || [] }));
}

export async function fetchJobById(id) {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return null;

  const { data, error } = await supabase
    .from('jobs')
    .select(`*, clients!jobs_client_id_fkey(first_name, last_name, notes, ai_context, tags, pending_note, pending_note_source_job_id)`)
    .eq('id', id)
    .eq('business_id', businessId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const c = data.clients;
  const clientName = c
    ? [c.first_name, c.last_name].filter(Boolean).join(' ')
    : 'Unknown';
  const { clients: _dropped, ...jobRow } = data;
  const jobWorkers = await fetchJobWorkers(id);

  // Bill-to company name, resolved in JS (not a PostgREST embed: the second jobs->clients
  // FK would make an un-hinted embed ambiguous, and fresh FKs are not embedded here).
  let billing_client_name = null;
  if (data.bill_to_client_id && data.bill_to_client_id !== data.client_id) {
    const { data: bc } = await supabase
      .from('clients')
      .select('first_name, last_name, company_name')
      .eq('id', data.bill_to_client_id)
      .eq('business_id', businessId)
      .maybeSingle();
    billing_client_name = bc
      ? (bc.company_name?.trim() || [bc.first_name, bc.last_name].filter(Boolean).join(' ') || null)
      : null;
  }

  let client_recent_notes = [];
  if (data.client_id) {
    const { data: recentNotes } = await supabase
      .from('jobs')
      .select('completion_notes, scheduled_date')
      .eq('client_id', data.client_id)
      .eq('business_id', businessId)
      .eq('job_status', 'Completed')
      .not('completion_notes', 'is', null)
      .neq('id', id)
      .order('scheduled_date', { ascending: false })
      .limit(2);
    client_recent_notes = (recentNotes || []).filter(r => r.completion_notes?.trim());
  }

  return {
    ...decorateJob({ ...jobRow, workers: jobWorkers }),
    client_name: clientName,
    billing_client_name,
    client_notes: c?.notes || '',
    client_ai_context: c?.ai_context || {},
    client_tags: c?.tags || [],
    client_recent_notes,
    client_pending_note: c?.pending_note || '',
    client_pending_note_source_job_id: c?.pending_note_source_job_id || null,
  };
}

/**
 * Deterministic unpaid-balance lookup for a client's OTHER completed jobs
 * (excludes `excludeJobId`, typically the job currently open in
 * JobDetailSheet). Mirrors the shape and math of api/_lib/pushAlerts.js's
 * server-side `computeUnpaidBalance` (owed = finalized total − non-void
 * payments, oldest unpaid job's date) — reimplemented here rather than
 * imported, since that file lives in the Vercel functions tree, not the
 * frontend bundle. Uses computeJobFinancials() per CLAUDE.md's "never read
 * total_amount raw" rule rather than the server's raw-column read.
 * Returns { amount, oldestDate } or null when nothing is owed.
 * `clientId` is the BILLING client: jobs billed to a company count against the
 * company, not the service client (Bill-To, v0.13.122).
 */
export async function fetchClientUnpaidBalance(clientId, excludeJobId, business) {
  if (!clientId) return null;
  const businessId = await getCurrentBusinessId();
  if (!businessId) return null;

  const { data: priorJobs, error: jobsErr } = await supabase
    .from('jobs')
    .select('id, scheduled_date, pricing_type, actual_duration, estimated_hours, flat_rate, subtotal, additional_costs_json, additional_cost, additional_cost_notes, tax_enabled, hst_amount, job_status')
    .or(billedToFilter(clientId))
    .eq('business_id', businessId)
    .eq('job_status', 'Completed')
    .is('deleted_at', null)
    .neq('id', excludeJobId || '00000000-0000-0000-0000-000000000000')
    .order('scheduled_date', { ascending: true });
  if (jobsErr) throw jobsErr;
  if (!priorJobs?.length) return null;

  const jobIds = priorJobs.map(j => j.id);
  const { data: pays, error: paysErr } = await supabase
    .from('payments')
    .select('job_id, amount')
    .in('job_id', jobIds)
    .eq('is_void', false);
  if (paysErr) throw paysErr;

  const paidByJob = {};
  (pays || []).forEach(p => { paidByJob[p.job_id] = (paidByJob[p.job_id] || 0) + Number(p.amount); });

  let total = 0;
  let oldestDate = null;
  for (const j of priorJobs) {
    const jobTotal = computeJobFinancials(j, business).total;
    const paid = paidByJob[j.id] || 0;
    const owed = jobTotal - paid;
    if (owed > 0.005) {
      total += owed;
      if (!oldestDate || j.scheduled_date < oldestDate) oldestDate = j.scheduled_date;
    }
  }
  const rounded = Math.round(total * 100) / 100;
  return rounded > 0.005 ? { amount: rounded, oldestDate } : null;
}

export async function createJob(payload) {
  const businessId = await getCurrentBusinessId();
  const recurrence = payload.ai_context?.recurrence_rule;
  const { worker_id: assignWorkerId, worker_pay: assignWorkerPay, ...payloadNoWorker } = payload;
  const cleanPayload = normalizeJobPayload(payloadNoWorker);

  if (recurrence && recurrence !== 'None') {
    return createRecurringSeries(cleanPayload, businessId, assignWorkerId, assignWorkerPay);
  }

  const { data, error } = await supabase
    .from('jobs')
    .insert({ ...cleanPayload, business_id: businessId })
    .select()
    .single();
  if (error) throw error;
  if (assignWorkerId) {
    await setJobWorkers(data.id, businessId, [{ worker_id: assignWorkerId, pay: assignWorkerPay ?? null }]);
  }
  const decorated = decorateJob(data);
  await triggerGCalSync(decorated.id, 'upsert');
  return decorated;
}

async function createRecurringSeries(payload, businessId, assignWorkerId, assignWorkerPay) {
  // 1. Create the template
  const { data: template, error: tErr } = await supabase
    .from('job_templates')
    .insert({
      business_id: businessId,
      client_id: payload.client_id,
      service_name: payload.service_name,
      frequency: payload.ai_context?.recurrence_rule,
      preferred_time: payload.scheduled_time,
      pricing_type: payload.pricing_type || 'Flat',
      estimated_hours: payload.estimated_hours,
      flat_rate: payload.flat_rate,
      notes: payload.job_notes,
      // Series default Bill To: new visits inherit it (Bill-To, v0.13.122).
      bill_to_client_id: normalizeBillTo(payload.bill_to_client_id, payload.client_id),
    })
    .select()
    .single();
  if (tErr) throw tErr;

  // 2. Generate occurrences (Initial + 11 more = ~3-12 months depending on frequency)
  const count = template.frequency === 'Weekly' ? 12 : template.frequency === 'Biweekly' ? 6 : 4;
  const occurrences = [];
  let currentDateStr = payload.scheduled_date;

  for (let i = 0; i < count; i++) {
    const occurrence = normalizeJobPayload({
      ...payload,
      business_id: businessId,
      template_id: template.id,
      scheduled_date: currentDateStr,
      ai_context: {
        ...omitKeys(payload.ai_context, PER_JOB_AI_CONTEXT_KEYS),
        template_id: template.id,
        occurrence_index: i,
      }
    });
    occurrences.push(occurrence);

    // Advance date using string-based UTC math to avoid DST drift
    if (template.frequency === 'Weekly') currentDateStr = addDaysToDateStr(currentDateStr, 7);
    else if (template.frequency === 'Biweekly') currentDateStr = addDaysToDateStr(currentDateStr, 14);
    else if (template.frequency === 'Monthly') currentDateStr = addMonthsToDateStr(currentDateStr, 1);
  }

  const { data, error } = await supabase
    .from('jobs')
    .insert(occurrences)
    .select();
  if (error) throw error;

  if (assignWorkerId) {
    await Promise.all(data.map(j =>
      setJobWorkers(j.id, businessId, [{ worker_id: assignWorkerId, pay: assignWorkerPay ?? null }])
    ));
  }

  const results = data.map(decorateJob);
  // Sync all occurrences to GCal
  await Promise.allSettled(results.map(j => triggerGCalSync(j.id, 'upsert')));

  return results[0];
}

/**
 * seriesAction 'future' / 'all': `patch` must hold ONLY what the user changed (buildSeriesChanges),
 * because it is written to every upcoming visit. Money goes in series.money and is applied per visit.
 */
export async function updateJob(id, patch, seriesAction = 'this', series = {}) {
  const businessId = await getCurrentBusinessId();
  // Worker assignment (worker_id/worker_pay/worker_paid) lives in job_workers,
  // not on the jobs row — pulled out of the patch and handled separately below.
  // Keyed off 'worker_id' in patch specifically (not worker_pay/worker_paid
  // alone) since a full reassignment always sends all three together
  // (JobDetailSheet's saveEdit); a bare { worker_paid } patch used to exist
  // pre-cutover but callers now go through markJobWorkerPaid directly instead.
  const hasWorkerReassignment = 'worker_id' in patch;
  const { worker_id, worker_pay, worker_paid, ...patchNoWorker } = patch;
  const cleanPatch = { ...normalizeJobPayload(patchNoWorker), updated_at: new Date().toISOString() };

  if (seriesAction === 'this') {
    if (cleanPatch.ai_context) {
      // The caller's ai_context comes from an in-memory snapshot that may be stale:
      // keep the server-owned keys (gcal_event_id, …) from the job's current row.
      const { data: fresh, error: freshErr } = await supabase
        .from('jobs')
        .select('ai_context')
        .eq('id', id)
        .eq('business_id', businessId)
        .single();
      if (freshErr) throw freshErr;
      cleanPatch.ai_context = mergeAiContextForJobSave(fresh?.ai_context, cleanPatch.ai_context);
    }
    const { data, error } = await supabase
      .from('jobs')
      .update(cleanPatch)
      .eq('id', id)
      .eq('business_id', businessId)
      .select()
      .single();
    if (error) throw error;
    assertWrote(data, 'updateJob:this');
    let jobWorkers = [];
    if (hasWorkerReassignment) {
      jobWorkers = worker_id
        ? await setJobWorkers(id, businessId, [{ worker_id, pay: worker_pay ?? null, paid: worker_paid ?? false }])
        : await setJobWorkers(id, businessId, []);
    }
    // Backstop (jobDraftPolicy): a money edit can silently invalidate payment_status
    // (e.g. rate change on a Paid job). Re-derive from the payments sum unless the
    // caller set payment_status itself (recordPayment does — it already derived it).
    if (!('payment_status' in cleanPatch) && MONEY_FIELDS.some(f => f in cleanPatch)) {
      data.payment_status = await rederivePaymentStatus(id);
    }
    const decorated = hasWorkerReassignment
      ? decorateJob({ ...data, workers: jobWorkers })
      : decorateJob(data);
    triggerGCalSync(id, 'upsert');
    return decorated;
  }

  // For 'future' or 'all', we need context from the current job
  const { data: job, error: fErr } = await supabase
    .from('jobs')
    .select('template_id, scheduled_date, ai_context')
    .eq('id', id)
    .eq('business_id', businessId)
    .single();
  if (fErr) throw fErr;
  if (!job.template_id) throw new Error('This job is not part of a series. Reopen it and try again.');

  // The date is never shared with the other visits (see the last write below)
  const seriesPatchBase = { ...cleanPatch };
  delete seriesPatchBase.scheduled_date;
  let aiContextPatch = null;
  if (seriesPatchBase.ai_context) {
    const before = job.ai_context || {};
    const after = seriesPatchBase.ai_context;
    aiContextPatch = {};
    for (const key of Object.keys(after)) {
      // Per-visit / server-owned keys never propagate to sibling jobs.
      if (PER_JOB_AI_CONTEXT_KEYS.includes(key)) continue;
      if (JSON.stringify(after[key]) !== JSON.stringify(before[key])) {
        aiContextPatch[key] = after[key];
      }
    }
    delete seriesPatchBase.ai_context;
  }

  let query = supabase
    .from('jobs')
    .select()
    .eq('template_id', job.template_id)
    .eq('business_id', businessId)
    .eq('job_status', 'Scheduled') // Only touch upcoming jobs
    .is('deleted_at', null); // a deleted visit must not be edited or re-synced to Google

  if (seriesAction === 'future') {
    query = query.gte('scheduled_date', job.scheduled_date);
  }

  const { data: targetJobs, error: targetErr } = await query;
  if (targetErr) throw targetErr;

  const { money = null, business = null } = series;
  // Without the business row, tax would be worked out as zero.
  if (money && !business) throw new Error('Still loading your business settings. Try again in a moment.');
  const changesWorkers = hasWorkerReassignment || worker_pay !== undefined || worker_paid !== undefined;
  const currentWorkers = changesWorkers || 'owner_attending' in patch ? await fetchJobWorkersForJobs(targetJobs.map(j => j.id), businessId) : {};
  // Another visit whose helper was already paid keeps that helper (and its "I'm going too").
  const keepsPaidHelper = (jobId) => jobId !== id && !!currentWorkers[jobId]?.[0]?.paid;

  const saveAgain = (err) => {
    throw new Error(`Not every visit was saved. Tap Save again. (${err.message})`);
  };

  const writeVisit = async (tj) => {
    const jobPatch = { ...seriesPatchBase, ...(money ? seriesMoneyPatch(tj, money, business, tj.id === id) : {}) };
    // The tick belongs to a visit with a helper: a tick-only change skips visits without one.
    if (hasWorkerReassignment ? keepsPaidHelper(tj.id) : !currentWorkers[tj.id]) delete jobPatch.owner_attending;
    // An edited note is a new note: reopen it on visits where the old one was marked Done.
    if ('job_notes' in seriesPatchBase && tj.notes_resolved_at
      && (seriesPatchBase.job_notes || '') !== (tj.job_notes || '')) {
      jobPatch.notes_resolved_at = null;
    }
    if (aiContextPatch) {
      jobPatch.ai_context = { ...(tj.ai_context || {}), ...aiContextPatch };
    }
    // A moved service address invalidates this visit's cached drive time to it. drive_to* are
    // per-visit keys that never propagate, so each target is stripped here (the edited visit
    // included). Unchanged address: keep the cache (a recompute is a paid Maps call).
    if ('service_location' in seriesPatchBase
      && serviceLocationAddress(seriesPatchBase.service_location) !== serviceLocationAddress(tj.service_location)) {
      const { drive_to: _d, drive_to_live: _dl, ...rest } = jobPatch.ai_context ?? tj.ai_context ?? {};
      jobPatch.ai_context = rest;
    }
    const { data: updated, error: upErr } = await supabase
      .from('jobs')
      .update(jobPatch)
      .eq('id', tj.id)
      .eq('business_id', businessId)
      .select()
      .single();
    if (upErr) throw upErr;
    // Same backstop as a single save: new totals can change Paid / Partial.
    if (money) updated.payment_status = await rederivePaymentStatus(tj.id);
    return updated;
  };

  // These are separate writes, so a failure can leave some done and the owner saves again. The
  // edited visit goes after the others because "what changed" in ai_context is read from it.
  const others = await Promise.all(targetJobs.filter(tj => tj.id !== id).map(writeVisit)).catch(saveAgain);
  const edited = await Promise.all(targetJobs.filter(tj => tj.id === id).map(writeVisit)).catch(saveAgain);
  const data = [...edited, ...others];

  assertWrote(data, 'updateJob:series');

  if (changesWorkers) {
    const editedWorkerId = currentWorkers[id]?.[0]?.worker_id ?? null;
    await Promise.all(data.map(j => {
      const cur = currentWorkers[j.id]?.[0] ?? null;
      const isEdited = j.id === id;
      if (keepsPaidHelper(j.id)) return null;
      // A pay-only change is for the same helper's visits.
      if (!isEdited && !hasWorkerReassignment && (worker_pay === undefined || cur?.worker_id !== editedWorkerId)) return null;
      const nextId = hasWorkerReassignment ? worker_id : cur?.worker_id;
      if (!nextId) return setJobWorkers(j.id, businessId, []);
      const keptPaid = cur?.worker_id === nextId ? !!cur.paid : false;
      return setJobWorkers(j.id, businessId, [{
        worker_id: nextId,
        pay: worker_pay !== undefined ? worker_pay : (cur?.pay ?? null),
        paid: isEdited && worker_paid !== undefined ? worker_paid : keptPaid, // paid is per visit
      }]);
    })).catch(saveAgain);
  }

  // 'all' also changes the template itself, again only the fields that changed.
  if (seriesAction === 'all') {
    const templatePatch = Object.fromEntries(Object.entries({
      service_name: cleanPatch.service_name,
      preferred_time: cleanPatch.scheduled_time,
      pricing_type: money?.rateType, // a rate is always stored with its type
      estimated_hours: money?.hours,
      flat_rate: money?.rate,
      notes: cleanPatch.job_notes,
    }).filter(([, v]) => v !== undefined));
    if (Object.keys(templatePatch).length) {
      const { error: tplErr } = await supabase
        .from('job_templates')
        .update(templatePatch)
        .eq('id', job.template_id)
        .eq('business_id', businessId);
      if (tplErr) saveAgain(tplErr);
    }
  }

  // A new date moves only the edited visit (Joel, 2026-12-09), and is the very last write: "future"
  // counts from this visit's stored date, so saving again after a failure must still find the old one.
  if ('scheduled_date' in cleanPatch && cleanPatch.scheduled_date !== job.scheduled_date) {
    const { drive_to: _d, drive_to_live: _dl, ...ai_context } = edited[0].ai_context ?? {};
    const { data: moved, error: moveErr } = await supabase
      .from('jobs')
      .update({ scheduled_date: cleanPatch.scheduled_date, ai_context, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('business_id', businessId)
      .select()
      .single();
    if (moveErr) saveAgain(moveErr);
    Object.assign(edited[0], moved);
  }

  // Every affected visit, awaited: closing the app mid-way would leave the rest stale in Google.
  await syncJobsToGCal(data);

  return decorateJob(data.find(j => j.id === id) || data[0]);
}

/**
 * Sets (or clears, with null/'') a job's Bill To. Dedicated path, NOT updateJob(...,'all'):
 * updateJob's series scopes only touch Scheduled jobs, but a bill-to move must also reach
 * Completed visits that haven't been sent yet.
 *
 * scope 'this'   - just this job; throws if a Completed job is locked (see billToChangeBlocker).
 * scope 'future' - this visit and every later one in its series (template_id, date >= this
 *                  one): Scheduled jobs + eligible Completed jobs; locked ones are skipped and
 *                  reported. Also sets job_templates.bill_to_client_id so new visits inherit it.
 *
 * A Completed job leaving a per-job invoice is unlinked (the invoice is voided if that empties
 * it); a Completed job returning to its service client gets its per-job invoice back.
 *
 * @returns {Promise<{updated:number, skipped:{id:string, date:string, reason:string}[]}>}
 */
export async function setJobBillTo(jobId, billToClientId, scope = 'this') {
  const businessId = await getCurrentBusinessId();
  const { data: job, error: jobErr } = await supabase
    .from('jobs')
    .select('id, client_id, template_id, scheduled_date, job_status')
    .eq('id', jobId)
    .eq('business_id', businessId)
    .single();
  if (jobErr) throw jobErr;

  const next = normalizeBillTo(billToClientId, job.client_id);
  if (next) {
    const { data: target, error: targetErr } = await supabase
      .from('clients').select('id').eq('id', next).eq('business_id', businessId).is('deleted_at', null).maybeSingle();
    if (targetErr) throw targetErr;
    if (!target) throw new Error('That client could not be found. Pick the Bill to again.');
  }

  let targets = [job];
  if (scope === 'future' && job.template_id) {
    const { data: series, error: seriesErr } = await supabase
      .from('jobs')
      .select('id, client_id, template_id, scheduled_date, job_status')
      .eq('template_id', job.template_id)
      .eq('business_id', businessId)
      .gte('scheduled_date', job.scheduled_date)
      .is('deleted_at', null)
      .in('job_status', ['Scheduled', 'Completed']);
    if (seriesErr) throw seriesErr;
    targets = series ?? [];
    if (!targets.some(t => t.id === job.id)) targets.push(job);
  }

  // Eligibility for Completed targets: invoice kind/sent state + credit payments.
  const completedIds = targets.filter(t => t.job_status === 'Completed').map(t => t.id);
  const invoiceByJob = new Map();
  const jobsByInvoice = new Map();
  const creditJobIds = new Set();
  const issuedJobIds = new Set();
  if (completedIds.length > 0) {
    const { data: links, error: linkErr } = await supabase.from('invoice_jobs')
      .select('job_id, invoice_id').in('job_id', completedIds).eq('business_id', businessId);
    if (linkErr) throw linkErr;
    const invoiceIds = [...new Set((links ?? []).map(l => l.invoice_id))];
    if (invoiceIds.length > 0) {
      const [{ data: invs, error: invErr }, { data: allLinks, error: allErr }] = await Promise.all([
        supabase.from('invoices').select('id, kind, status').in('id', invoiceIds).eq('business_id', businessId),
        supabase.from('invoice_jobs').select('job_id, invoice_id').in('invoice_id', invoiceIds).eq('business_id', businessId),
      ]);
      if (invErr) throw invErr;
      if (allErr) throw allErr;
      const invMap = new Map((invs ?? []).map(i => [i.id, i]));
      for (const l of links ?? []) invoiceByJob.set(l.job_id, invMap.get(l.invoice_id) ?? null);
      const memberIds = [...new Set((allLinks ?? []).map(l => l.job_id))];
      const { data: members, error: memErr } = await supabase.from('jobs')
        .select('id, invoice_sent_at, receipt_sent_at').in('id', memberIds).eq('business_id', businessId);
      if (memErr) throw memErr;
      const memberMap = new Map((members ?? []).map(m => [m.id, m]));
      for (const l of allLinks ?? []) {
        if (!jobsByInvoice.has(l.invoice_id)) jobsByInvoice.set(l.invoice_id, []);
        jobsByInvoice.get(l.invoice_id).push(memberMap.get(l.job_id));
      }
    }
    const { data: creditPays, error: creditErr } = await supabase.from('payments')
      .select('job_id').in('job_id', completedIds).eq('business_id', businessId)
      .eq('payment_method', 'Credit').eq('is_void', false);
    if (creditErr) throw creditErr;
    (creditPays ?? []).forEach(p => creditJobIds.add(p.job_id));
    const { data: issuedRows, error: issuedErr } = await supabase.from('client_credits')
      .select('job_id').in('job_id', completedIds).eq('business_id', businessId).eq('kind', 'issued');
    if (issuedErr) throw issuedErr;
    (issuedRows ?? []).forEach(r => issuedJobIds.add(r.job_id));
  }

  const eligible = [];
  const skipped = [];
  for (const t of targets) {
    const invoice = invoiceByJob.get(t.id) ?? null;
    const reason = billToChangeBlocker({
      job: t,
      invoice,
      invoiceJobs: invoice ? jobsByInvoice.get(invoice.id) : [],
      hasCreditPayment: creditJobIds.has(t.id),
      hasIssuedCredit: issuedJobIds.has(t.id),
    });
    if (reason) {
      if (scope !== 'future') throw new Error(`Can't change Bill to on this job: ${reason}.`);
      skipped.push({ id: t.id, date: t.scheduled_date, reason });
    } else {
      eligible.push(t);
    }
  }

  if (eligible.length > 0) {
    const { data: updated, error: upErr } = await supabase
      .from('jobs')
      .update({ bill_to_client_id: next, updated_at: new Date().toISOString() })
      .in('id', eligible.map(t => t.id))
      .eq('business_id', businessId)
      .select('id');
    if (upErr) throw upErr;
    assertWrote(updated, 'setJobBillTo');
  }

  // Invoice fallout for Completed jobs that moved.
  for (const t of eligible.filter(e => e.job_status === 'Completed')) {
    const invoice = invoiceByJob.get(t.id) ?? null;
    const onLiveInvoice = invoice && invoice.status !== 'Void';
    if (next) {
      if (onLiveInvoice) await unlinkJobFromInvoice(t.id);
    } else if (!onLiveInvoice) {
      await generateInvoiceForJob(t.id);
    }
  }

  if (scope === 'future' && job.template_id) {
    const { error: tplErr } = await supabase
      .from('job_templates')
      .update({ bill_to_client_id: next })
      .eq('id', job.template_id)
      .eq('business_id', businessId);
    if (tplErr) throw tplErr;
  }

  return { updated: eligible.length, skipped };
}

// Marks a job's pre-job note (job_notes) done/open — pass an ISO string to
// mark done, null to undo. Deliberately NOT routed through updateJob: that
// fires triggerGCalSync on every 'this' update and can fan out across a
// series — marking a note done must never touch Google Calendar or other
// jobs. See design doc §3.3.
export async function setJobNoteResolved(jobId, resolvedAtIsoOrNull) {
  const businessId = await getCurrentBusinessId();
  const { data, error } = await supabase
    .from('jobs')
    .update({ notes_resolved_at: resolvedAtIsoOrNull, updated_at: new Date().toISOString() })
    .eq('id', jobId)
    .eq('business_id', businessId)
    .select('id, notes_resolved_at')
    .single();
  if (error) throw error;
  assertWrote(data, 'setJobNoteResolved');
  return data;
}

export async function softDeleteJob(id, seriesAction = 'this') {
  const businessId = await getCurrentBusinessId();
  const deletedAt = new Date().toISOString();

  if (seriesAction === 'this') {
    const { data, error } = await supabase
      .from('jobs')
      .update({ deleted_at: deletedAt })
      .eq('id', id)
      .eq('business_id', businessId)
      .select()
      .single();
    if (error) throw error;
    assertWrote(data, 'softDeleteJob:this');
    await triggerGCalSync(id, 'delete');
    return decorateJob(data);
  }

  const { data: job, error: fErr } = await supabase
    .from('jobs')
    .select('template_id, scheduled_date')
    .eq('id', id)
    .eq('business_id', businessId)
    .single();
  if (fErr) throw fErr;
  if (!job.template_id) return softDeleteJob(id, 'this');

  let query = supabase
    .from('jobs')
    .update({ deleted_at: deletedAt })
    .eq('template_id', job.template_id)
    .eq('business_id', businessId)
    .eq('job_status', 'Scheduled'); // Protect historical/completed jobs

  if (seriesAction === 'future') {
    query = query.gte('scheduled_date', job.scheduled_date);
  }

  const { data, error } = await query.select();
  if (error) throw error;
  assertWrote(data, 'softDeleteJob:series');

  await Promise.allSettled(data.slice(0, 20).map(j => triggerGCalSync(j.id, 'delete')));

  if (seriesAction === 'all') {
    await supabase
      .from('job_templates')
      .update({ deleted_at: deletedAt, active: false })
      .eq('id', job.template_id)
      .eq('business_id', businessId);
  }

  return decorateJob(data[0]);
}

export async function cancelJob(id, reason) {
  const businessId = await getCurrentBusinessId();
  const { data: current, error: fetchErr } = await supabase
    .from('jobs')
    .select('ai_context')
    .eq('id', id)
    .eq('business_id', businessId)
    .single();
  if (fetchErr) throw fetchErr;

  const { data, error } = await supabase
    .from('jobs')
    .update({
      job_status: 'Cancelled',
      updated_at: new Date().toISOString(),
      ai_context: {
        ...(current?.ai_context || {}),
        cancellation_reason: reason,
        cancelled_at: new Date().toISOString(),
      },
    })
    .eq('id', id)
    .eq('business_id', businessId)
    .select()
    .single();
  if (error) throw error;
  assertWrote(data, 'cancelJob');
  // Remove cancelled jobs from Google Calendar
  triggerGCalSync(id, 'delete');
  return decorateJob(data);
}

export async function archiveClientJobs(clientId) {
  const businessId = await getCurrentBusinessId();
  const { error } = await supabase
    .from('jobs')
    .update({ deleted_at: new Date().toISOString() })
    .eq('client_id', clientId)
    .eq('business_id', businessId)
    .is('deleted_at', null);
  if (error) throw error;
}

// A job on a period invoice that has been emailed (any job on it has invoice_sent_at /
// receipt_sent_at: the email path stamps the jobs, it never sets invoices.status) or is paid is
// part of that invoice's record: reverting or deleting it would silently change a document the
// company already holds.
async function assertNotOnLockedPeriodInvoice(jobId, businessId, verb) {
  const { data: link, error: linkErr } = await supabase.from('invoice_jobs')
    .select('invoice_id').eq('job_id', jobId).eq('business_id', businessId).maybeSingle();
  if (linkErr) throw linkErr;
  if (!link) return;
  const { data: inv, error: invErr } = await supabase.from('invoices')
    .select('invoice_number, kind, status, client_id, period_start').eq('id', link.invoice_id).eq('business_id', businessId).maybeSingle();
  if (invErr) throw invErr;
  if (inv?.kind !== 'period' || inv.status === 'Void') return;
  const { data: onInvoice, error: onErr } = await supabase.from('invoice_jobs')
    .select('jobs(*)').eq('invoice_id', link.invoice_id).eq('business_id', businessId);
  if (onErr) throw onErr;
  const emailed = (onInvoice ?? []).some(l => l.jobs?.invoice_sent_at || l.jobs?.receipt_sent_at);
  if (!emailed && (inv.status === 'Draft')) return;
  const { data: co, error: coErr } = await supabase.from('clients')
    .select('company_name').eq('id', inv.client_id).eq('business_id', businessId).maybeSingle();
  if (coErr) throw coErr;
  const who = co?.company_name ? `${co.company_name}'s` : 'a company';
  const month = monthLabel(inv.period_start);
  throw new Error(`Can't ${verb} this job: it is on ${who}${month ? ` ${month}` : ''} invoice (#${inv.invoice_number}), which has already been ${emailed ? 'sent' : String(inv.status).toLowerCase()}. Remove it from that invoice first.`);
}

export async function hardDeleteJob(id) {
  const businessId = await getCurrentBusinessId();

  // Must capture this BEFORE deleting the job: clients.pending_note_source_job_id
  // has an ON DELETE SET NULL FK to jobs.id, so the delete below already auto-clears
  // the *pointer* as part of the same statement — but leaves the stale pending_note
  // TEXT behind with nothing left to find it by afterward. Look it up first.
  const { data: notedClients, error: noteFetchErr } = await supabase
    .from('clients').select('id')
    .eq('business_id', businessId)
    .eq('pending_note_source_job_id', id);
  if (noteFetchErr) throw noteFetchErr;

  await assertNotOnLockedPeriodInvoice(id, businessId, 'delete');

  const { error: delPayErr } = await supabase.from('payments').delete().eq('job_id', id).eq('business_id', businessId);
  if (delPayErr) throw delPayErr;
  // Unlink through the shared helper so the invoice it leaves is recalculated (or voided if empty)
  // instead of keeping a stale total.
  await unlinkJobFromInvoice(id);
  const { error: delWorkersErr } = await supabase.from('job_workers').delete().eq('job_id', id).eq('business_id', businessId);
  if (delWorkersErr) throw delWorkersErr;
  const { error } = await supabase.from('jobs').delete().eq('id', id).eq('business_id', businessId);
  if (error) throw error;

  // A hard-deleted job that was the source of an in-flight carried-forward
  // client note would otherwise leave that note's text dangling — silently
  // resurfacing on the client's next new job. Clear it for whichever client(s)
  // we found above; the FK already nulled their pending_note_source_job_id.
  if (notedClients?.length) {
    const { error: noteErr } = await supabase.from('clients')
      .update({ pending_note: null, pending_note_source_job_id: null })
      .in('id', notedClients.map(c => c.id));
    if (noteErr) throw noteErr;
  }
}

export async function revertJobToPreCompletion(id) {
  const businessId = await getCurrentBusinessId();

  const { data: targetJob, error: targetJobErr } = await supabase
    .from('jobs')
    .select('client_id, bill_to_client_id')
    .eq('id', id)
    .eq('business_id', businessId)
    .single();
  if (targetJobErr) throw targetJobErr;
  await assertNotOnLockedPeriodInvoice(id, businessId, 'revert');

  // Credit this job issued/consumed lives on whichever client's ledger the rows were written
  // to: read the owners from the rows themselves (the billing client may have changed since),
  // falling back to the current billing client.
  const { data: creditOwners, error: ownersErr } = await supabase
    .from('client_credits').select('client_id').eq('job_id', id).eq('business_id', businessId);
  if (ownersErr) throw ownersErr;
  const ledgerClientIds = [...new Set([...(creditOwners ?? []).map(r => r.client_id), billingClientId(targetJob)].filter(Boolean))];

  // 1. Void all payments for this job (never hard-delete)
  const { error: voidPayErr } = await supabase
    .from('payments')
    .update({ is_void: true })
    .eq('job_id', id)
    .eq('business_id', businessId);
  if (voidPayErr) throw voidPayErr;

  // 2. Delete all client_credits ledger rows associated with this job (issued, applied, reclassified_to_tip)
  const { error: delCreditsErr } = await supabase
    .from('client_credits')
    .delete()
    .eq('job_id', id)
    .eq('business_id', businessId);
  if (delCreditsErr) throw delCreditsErr;

  // If reverting this job leaves the client's credit ledger in deficit (because credit
  // issued by this job was already consumed by other jobs), unwind those applications
  // newest-first using moveCreditBackFromJob until the deficit is eliminated.
  const unwoundJobIds = [];
  for (const clientId of ledgerClientIds) {
    let balance = await getClientCreditBalance(businessId, clientId);
    let iterations = 0;
    while (balance < -0.009) {
      iterations++;
      if (iterations > 50) {
        throw new Error('Exceeded maximum iterations while unwinding spent credit deficit');
      }
      const { data: appliedRows, error: appliedErr } = await supabase
        .from('client_credits')
        .select('job_id, created_at')
        .eq('business_id', businessId)
        .eq('client_id', clientId)
        .eq('kind', 'applied')
        .order('created_at', { ascending: false })
        .limit(1);
      if (appliedErr) throw appliedErr;
      if (!appliedRows || appliedRows.length === 0) {
        break;
      }
      const thatJobId = appliedRows[0].job_id;
      await moveCreditBackFromJob(businessId, clientId, thatJobId);
      unwoundJobIds.push(thatJobId);
      balance = await getClientCreditBalance(businessId, clientId);
    }
  }

  // 3. Find all invoices linked to this job and clean them up
  // A failed read here must throw, not fall through to the Void branch below
  // (an empty `links` from a failed read would wrongly look like "no invoices left").
  const { data: links, error: linksErr } = await supabase
    .from('invoice_jobs').select('invoice_id').eq('job_id', id).eq('business_id', businessId);
  if (linksErr) throw linksErr;

  for (const { invoice_id } of (links ?? [])) {
    const { error: delInvoiceLinkErr } = await supabase.from('invoice_jobs')
      .delete().eq('invoice_id', invoice_id).eq('job_id', id).eq('business_id', businessId);
    if (delInvoiceLinkErr) throw delInvoiceLinkErr;

    const { data: remaining, error: remainingErr } = await supabase
      .from('invoice_jobs').select('job_id').eq('invoice_id', invoice_id).eq('business_id', businessId);
    if (remainingErr) throw remainingErr;

    if (!remaining || remaining.length === 0) {
      const { error: voidErr } = await supabase.from('invoices')
        .update({ status: 'Void', deleted_at: new Date().toISOString() })
        .eq('id', invoice_id).eq('business_id', businessId);
      if (voidErr) throw voidErr;
    } else {
      // Business-aware total from the jobs that remain (a period invoice here is unsent: the guard
      // above refuses one that was emailed or paid, so its status is left exactly as it was).
      await recalcInvoiceTotal(invoice_id, businessId);
      const { data: inv, error: invKindErr } = await supabase.from('invoices')
        .select('kind').eq('id', invoice_id).eq('business_id', businessId).maybeSingle();
      if (invKindErr) throw invKindErr;
      if (inv?.kind !== 'period') {
        const { error: statusErr } = await supabase.from('invoices')
          .update({ status: 'Draft' }).eq('id', invoice_id).eq('business_id', businessId);
        if (statusErr) throw statusErr;
      }
    }
  }

  // 4. Revert job to pre-completion state
  const { error } = await supabase.from('jobs')
    .update({
      job_status: 'Scheduled',
      payment_status: '',
      payment_method: null,
      actual_duration: null,
      completion_notes: null,
      subtotal: null,
      hst_amount: null,
      total_amount: null,
    })
    .eq('id', id)
    .eq('business_id', businessId);
  if (error) throw error;

  // Reverting a completion nulls out completion_notes above — if this job was
  // the source of a still-pending carried-forward client note, that note's
  // text no longer exists anywhere but the client row. Clear it (scoped to
  // this exact job) rather than leave it dangling to resurface stale on the
  // client's next new job.
  const { error: noteErr } = await supabase.from('clients')
    .update({ pending_note: null, pending_note_source_job_id: null })
    .eq('business_id', businessId)
    .eq('pending_note_source_job_id', id);
  if (noteErr) throw noteErr;

  return { unwoundJobIds };
}

/**
 * Re-derives payment_status by comparing the non-void payments sum against the
 * job's recomputed total. The one source of truth for "is this job paid" —
 * called by recordPayment's logic and by updateJob's money-edit backstop.
 * Returns the derived status ('Paid' | 'Partial' | '').
 */
async function rederivePaymentStatus(jobId) {
  const businessId = await getCurrentBusinessId();

  const [{ data: job, error: jErr }, { data: pays, error: pErr }, { data: biz, error: bErr }] = await Promise.all([
    supabase.from('jobs').select('*').eq('id', jobId).eq('business_id', businessId).single(),
    supabase.from('payments').select('amount').eq('job_id', jobId).eq('is_void', false),
    supabase.from('businesses').select('hst_rate, tax_enabled, hourly_rate').eq('id', businessId).single(),
  ]);
  if (jErr) throw jErr;
  if (pErr) throw pErr;
  if (bErr) throw bErr;

  const paid = (pays ?? []).reduce((s, p) => s + Number(p.amount), 0);
  const total = computeJobFinancials(job, biz).total;
  const status = paid >= total - 0.01 && paid > 0 ? 'Paid' : paid > 0 ? 'Partial' : '';

  if (status !== job.payment_status) {
    const { error } = await supabase
      .from('jobs')
      .update({ payment_status: status })
      .eq('id', jobId)
      .eq('business_id', businessId);
    if (error) throw error;
  }
  return status;
}

// eslint-disable-next-line no-unused-vars
export async function recordPayment(jobId, amount, method = 'Cash', _paymentStatus = null, duration = null, jobNotes = null, additionalCosts = [], completionNotes = null, workerPaid = null, taxOverride = null) {
  const businessId = await getCurrentBusinessId();

  // 1. Get job info (need full fields for computeJobTotal to work correctly on hourly jobs)
  const { data: job, error: getErr } = await supabase
    .from('jobs')
    .select('client_id, bill_to_client_id, business_id, total_amount, additional_cost, hst_amount, service_id, flat_rate, pricing_type, actual_duration, estimated_hours, additional_costs_json, job_status')
    .eq('id', jobId)
    .eq('business_id', businessId)
    .single();
  if (getErr) throw getErr;

  const validCosts = (additionalCosts || []).filter(c => Number(c.amount) > 0);
  const costSum = validCosts.reduce((s, c) => s + Number(c.amount), 0);
  const costNotes = validCosts.map(c => c.description).filter(Boolean).join('; ');

  // Compute total against the values being written, not the stale pre-completion DB row.
  // The DB row still has job_status='Scheduled' and the old actual_duration/costs at this point.
  const liveJob = {
    ...job,
    job_status: 'Completed',
    actual_duration: duration,
    ...(validCosts.length > 0 ? { additional_costs_json: validCosts, additional_cost: costSum } : {}),
    ...(taxOverride !== null ? { tax_enabled: taxOverride } : {}),
  };
  const financials = computeJobFinancials(liveJob);
  const total = financials.total;

  // The client who owes: the Bill-To company when set, else the service client. Payments,
  // credit lookup/application and overpay credit all belong to them (never to the service
  // client of a company-billed job, whose own credit must not be spent or topped up here).
  const billingId = billingClientId(job);

  // 2. Insert into payments if amount > 0
  if (amount > 0) {
    const { data: payData, error: payErr } = await supabase
      .from('payments')
      .insert({
        business_id: businessId,
        job_id: jobId,
        client_id: billingId,
        amount: amount,
        payment_method: method,
        payment_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date()),
        notes: jobNotes,
      })
      .select();
    if (payErr) throw payErr;
    assertWrote(payData, 'recordPayment:insert');
  }

  // 3. Auto-apply any available client credit toward this job's balance —
  // once only per job (checked via a prior 'Credit'-method payments row).
  // Client account credit, not cash — modeled as a payments row so every
  // existing balance/paid-status readout (Finance, Home, invoices,
  // FinancialMathBreakdown) handles it for free. See docs/plans (client
  // credit design, 2026-08-26).
  const { data: priorPayments, error: priorPayErr } = await supabase
    .from('payments')
    .select('amount, payment_method')
    .eq('job_id', jobId)
    .eq('is_void', false);
  if (priorPayErr) throw priorPayErr;
  const alreadyRealPaid = (priorPayments ?? []).reduce((s, p) => s + Number(p.amount), 0);
  const alreadyAppliedCredit = (priorPayments ?? []).some(p => p.payment_method === 'Credit');
  // A company-billed visit is settled on the company's period invoice, so the company's credit is
  // NOT spent at wrap-up (it is used when that invoice is settled).
  if (!alreadyAppliedCredit && !isBilledElsewhere(job)) {
    const availableCredit = await getClientCreditBalance(businessId, billingId);
    const creditToApply = Math.min(availableCredit, Math.max(0, Math.round((total - alreadyRealPaid) * 100) / 100));
    if (creditToApply > 0.009) {
      const { error: creditPayErr } = await supabase
        .from('payments')
        .insert({
          business_id: businessId,
          job_id: jobId,
          client_id: billingId,
          amount: creditToApply,
          payment_method: 'Credit',
          payment_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date()),
        });
      if (creditPayErr) throw creditPayErr;
      await applyCredit(businessId, billingId, jobId, creditToApply);
    }
  }

  // 4. Always derive status from DB payments sum — never trust caller-supplied value
  const { data: existingPayments, error: paymentsErr } = await supabase
    .from('payments')
    .select('amount')
    .eq('job_id', jobId)
    .eq('is_void', false);
  if (paymentsErr) throw paymentsErr;
  const paid = (existingPayments ?? []).reduce((s, p) => s + Number(p.amount), 0);
  let status = paid >= total - 0.01 && paid > 0 ? 'Paid' : paid > 0 ? 'Partial' : (amount > 0 ? 'Partial' : '');

  // 5. If this payment pushed the job over its total, auto-issue the surplus
  // as client credit — once only per job (idempotency guard: only issue if
  // this job hasn't already issued credit before, e.g. on a later edit/resave).
  if (paid > total + 0.009) {
    const alreadyIssued = await getJobIssuedCredit(businessId, jobId);
    if (!alreadyIssued) {
      await issueCredit(businessId, billingId, jobId, paid - total);
    }
  }

  const jobPatch = {
    payment_status: status,
    job_status: 'Completed',
    payment_method: amount > 0 ? method : null,
    actual_duration: duration,
    completion_notes: completionNotes,
    subtotal: financials.subtotal,
    hst_amount: financials.taxAmount,
    total_amount: financials.total,
    ...(taxOverride !== null ? { tax_enabled: taxOverride } : {}),
  };
  if (validCosts.length > 0) {
    jobPatch.additional_costs_json = validCosts;
    jobPatch.additional_cost = costSum;
    jobPatch.additional_cost_notes = costNotes || null;
  }

  const updated = await updateJob(jobId, jobPatch);
  if (workerPaid !== null) await markJobWorkerPaid(jobId, workerPaid);

  // 4. AUTO-LEARNING: Update service default duration based on moving average
  // Flat-rate services keep the catalog duration the owner set; only hourly ones learn.
  if (duration > 0 && job.service_id && job.pricing_type === 'Hourly') {
    try {
      const { data: pastJobs } = await supabase
        .from('jobs')
        .select('actual_duration')
        .eq('service_id', job.service_id)
        .eq('business_id', businessId)
        .eq('job_status', 'Completed')
        .is('deleted_at', null)
        .not('actual_duration', 'is', null);

      if (pastJobs && pastJobs.length > 0) {
        const totalHours = pastJobs.reduce((sum, j) => sum + Number(j.actual_duration), 0);
        // Jobs run odd actual lengths (e.g. 73 min), but bookings only ever step in
        // 30-minute increments — snap the learned average to match, so the catalog
        // and new-job suggestions don't show ugly fractional hours like "2.28".
        const rawAvgMinutes = (totalHours / pastJobs.length) * 60;
        const avgMinutes = Math.max(30, Math.round(rawAvgMinutes / 30) * 30);

        await supabase
          .from('services')
          .update({ default_duration: avgMinutes })
          .eq('id', job.service_id)
          .eq('business_id', businessId);
          
        console.log(`[AI learning] Updated ${job.service_id} default duration to ${avgMinutes}m based on ${pastJobs.length} jobs.`);
      }
    } catch (learnErr) {
      console.warn('AI Learning Error (non-critical):', learnErr);
    }
  }

  // Generate or update invoice on every completion (creates on first complete, upgrades to Paid on full payment)
  try {
    await generateInvoiceForJob(jobId);
  } catch (invErr) {
    console.error('Auto Invoice Generation Error:', invErr);
  }

  triggerLearningEnrichment(job.client_id);
  return updated;
}

/**
 * Fetches completed, unpaid/partial jobs for a client — used by PostJobSheet
 * to offer Sandra the chance to bundle or settle them before the invoice PDF is opened.
 * Excludes the job that was just completed (excludeJobId).
 * `clientId` is the BILLING client: a service client's personal invoice must not offer
 * jobs billed to a company, and the company never gets offered the service client's own.
 */
export async function fetchOutstandingJobsForClient(clientId, excludeJobId) {
  const businessId = await getCurrentBusinessId();
  const { data } = await supabase
    .from('jobs')
    .select('id, scheduled_date, payment_status, flat_rate, subtotal, pricing_type, actual_duration, estimated_hours, additional_cost, additional_costs_json, hst_amount, tax_enabled, services(name)')
    .or(billedToFilter(clientId))
    .eq('business_id', businessId)
    .eq('job_status', 'Completed')
    .is('deleted_at', null)
    .neq('id', excludeJobId)
    .order('scheduled_date', { ascending: true });
  return (data ?? []).filter(j => !j.payment_status || j.payment_status === 'Partial');
}

// ---------- helpers ----------

function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().split('T')[0];
}

function addMonthsToDateStr(dateStr, months) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + months, d));
  return dt.toISOString().split('T')[0];
}

// Adds a derived `scheduled_at` ISO string in America/Toronto for UI sorting / time math,
// plus derived flat worker-assignment convenience fields from `j.workers` —
// the resolved job_workers rows (pre-joined with worker name/person_type by
// the caller via jobWorkersRepo's batch fetch). The DB stores scheduled_date +
// scheduled_time separately.
function decorateJob(j) {
  if (!j) return j;
  const iso = _composeTorontoISO(j.scheduled_date, j.scheduled_time);
  // For completed jobs with a recorded actual_duration, use it so end times
  // everywhere (Home, Calendar, overlap checker) reflect what actually happened.
  const actualHrs = j.job_status === 'Completed' && Number(j.actual_duration) > 0
    ? Number(j.actual_duration)
    : null;
  const durationHours = actualHrs ?? (j.estimated_hours != null ? Number(j.estimated_hours) : 0);
  const durationMin = durationHours > 0 ? Math.round(durationHours * 60) : null;

  const workers = Array.isArray(j.workers) ? j.workers : [];
  const primary = workers[0] || null;

  return {
    ...j,
    scheduled_at: iso,
    duration_est: durationMin,
    workers,
    worker_id: primary?.worker_id ?? null,
    worker_name: primary?.name ?? null,
    worker_pay: primary?.pay ?? null,
    worker_paid: primary?.paid ?? false,
    assignee_type: primary?.person_type ?? null,
  };
}

// Returns jobs within `windowMinutes` of the given scheduled_at ISO string
// that share at least one person (owner or assigned worker) with `candidate`.
// Operates on already-fetched + decorated jobs (so the UI can pre-load and
// then check conflicts without a roundtrip).
// When the shared person includes the owner AND the existing job has a known
// drive_to.durationValue (seconds), that travel time plus a 15-min comfort
// buffer replaces the flat windowMinutes threshold. Helper-only clashes always
// use the flat windowMinutes buffer.
// `candidate` = the job being booked: { workers, owner_attending }.
export function findConflicts(allJobs, scheduledAtISO, durationMin, windowMinutes, candidate) {
  const t = new Date(scheduledAtISO).getTime();
  if (Number.isNaN(t)) return [];
  const endT = t + durationMin * 60_000;
  const conflicts = [];
  for (const j of allJobs) {
    if (j.deleted_at) continue;
    if (j.job_status === 'Cancelled') continue;
    const shared = sharedPeople(candidate, j);
    if (shared.length === 0) continue;
    const jt = new Date(j.scheduled_at).getTime();
    if (Number.isNaN(jt)) continue;
    const je = jt + ((j.duration_est ?? 0) * 60_000);
    const overlap = jt < endT && je > t;
    const conflictOwner = shared.includes(OWNER_PERSON_ID);
    if (!overlap) {
      const gap = Math.min(Math.abs(jt - endT), Math.abs(t - je));
      const driveS = conflictOwner ? (j.ai_context?.drive_to?.durationValue ?? 0) : 0;
      const threshold = driveS > 0
        ? (Math.round(driveS / 60) + 15) * 60_000
        : windowMinutes * 60_000;
      if (gap >= threshold) continue;
    }
    const conflictWorkerNames = j.workers.filter(w => shared.includes(w.worker_id)).map(w => w.name).filter(Boolean);
    conflicts.push({ ...j, conflictOwner, conflictWorkerNames });
  }
  return conflicts;
}

// ---------- Safe ai_context patch (no GCal sync) ----------

// Use this instead of updateJob when only updating route/drive data.
// Does a fresh DB read before merging to avoid clobbering gcal_event_id
// written concurrently by the GCal sync handler.
// Per-job serialization for patchJobAiContext's read-merge-write. Home fires
// updateDailyRoutes (drive_to) and the live-GPS write (drive_to_live) at the
// same job on load; unserialized, whichever finishes last drops the other's key.
const aiContextQueues = new Map();

export function patchJobAiContext(id, contextPatch, columnPatch = {}) {
  const prev = aiContextQueues.get(id) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => patchJobAiContextNow(id, contextPatch, columnPatch));
  aiContextQueues.set(id, run);
  run.finally(() => { if (aiContextQueues.get(id) === run) aiContextQueues.delete(id); }).catch(() => {});
  return run;
}

async function patchJobAiContextNow(id, contextPatch, columnPatch) {
  const businessId = await getCurrentBusinessId();
  const { data: current, error: readErr } = await supabase
    .from('jobs')
    .select('ai_context')
    .eq('id', id)
    .eq('business_id', businessId)
    .single();
  if (readErr) throw readErr;

  const merged = { ...(current?.ai_context || {}), ...contextPatch };

  const { error } = await supabase
    .from('jobs')
    .update({ ai_context: merged, updated_at: new Date().toISOString(), ...columnPatch })
    .eq('id', id)
    .eq('business_id', businessId);
  if (error) throw error;
}

// ---------- GCal Sync + Learning ----------

function triggerLearningEnrichment(clientId) {
  if (!clientId) return;
  authHeaders()
    .then(headers => fetch('/api/ai/enrich-client', {
      method: 'POST',
      headers,
      body: JSON.stringify({ clientId }),
    }))
    .catch(err => console.error('Learning enrichment error:', err));
}

// Upserts the given jobs to Google Calendar, GCAL_BATCH at a time (each call is a Vercel
// function + Google round trip). Upcoming visits go first, in date order, then any past ones.
// Never rejects on a sync failure: triggerGCalSync logs it.
const GCAL_BATCH = 6;
async function syncJobsToGCal(jobs) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
  const day = (j) => String(j.scheduled_date ?? '');
  const ordered = [...jobs].sort((a, b) => (day(a) < today) - (day(b) < today) || day(a).localeCompare(day(b)));
  for (let i = 0; i < ordered.length; i += GCAL_BATCH) {
    await Promise.allSettled(ordered.slice(i, i + GCAL_BATCH).map(j => triggerGCalSync(j.id, 'upsert')));
  }
}

async function triggerGCalSync(jobId, action = 'upsert') {
  try {
    const res = await fetch('/api/sync/gcal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, action }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.status === 'token_expired') {
      window.dispatchEvent(new CustomEvent('gcal-token-expired'));
    } else if (!res.ok) {
      logClientError(new Error(`GCal sync failed: ${res.status} ${data.error || ''}`), { jobId, action, source: 'triggerGCalSync' });
    }
  } catch (e) {
    logClientError(e, { jobId, action, source: 'triggerGCalSync' });
  }
}

// ---------- Normalization ----------

function normalizeJobPayload(payload) {
  if (!payload) return payload;
  const clean = { ...payload };
  
  // 1. Normalize Time (Force HH:mm:00)
  if (clean.scheduled_time && typeof clean.scheduled_time === 'string') {
    const parts = clean.scheduled_time.split(':');
    if (parts.length === 1 && parts[0].length === 4) { // handle "1000"
      clean.scheduled_time = `${parts[0].slice(0,2)}:${parts[0].slice(2,4)}:00`;
    } else if (parts.length === 2) { // handle "10:00"
      clean.scheduled_time = `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:00`;
    } else if (parts.length === 3) { // handle "10:00:00"
      clean.scheduled_time = `${parts[0].padStart(2, '0')}:${parts[1].padStart(2, '0')}:${parts[2].padStart(2, '0')}`;
    }
  }

  // Bill To: '' (picker cleared) or same-as-client is stored as NULL.
  if ('bill_to_client_id' in clean) {
    clean.bill_to_client_id = normalizeBillTo(clean.bill_to_client_id, clean.client_id);
  }

  // Service location: empty / whitespace-only is stored as NULL (client's own address).
  if ('service_location' in clean) {
    clean.service_location = normalizeServiceLocation(normalizeLocationPhone(clean.service_location));
  }

  // 2. Ensure numbers are numbers
  if (clean.total_amount !== undefined) clean.total_amount = Number(clean.total_amount || 0);
  if (clean.estimated_hours !== undefined) clean.estimated_hours = Number(clean.estimated_hours || 0);

  return clean;
}
