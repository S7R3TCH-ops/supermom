// Async data-access layer for clients.
// Backed by Supabase, queries the existing `clients` table from supabase_schema.sql.
// All queries are scoped by the caller's business_id (resolved via getCurrentBusinessId).

import { supabase } from '../lib/supabase';
import { getCurrentBusinessId } from './currentBusiness';
import { summarizeCarriedNote } from './ai';
import { phoneDigits } from '../lib/phone';

function assertWrote(data, op) {
  const rows = Array.isArray(data) ? data : (data ? [data] : []);
  if (rows.length === 0) throw new Error(`${op} failed — no rows changed (RLS or filter mismatch)`);
}

// Narrow select for list queries — drops phone2, referral_source, created_at (not accessed by UI).
// fetchClientById keeps * for full profile/edit views.
const SELECT_LIST = 'id, first_name, last_name, company_name, unit_number, email, phone, street, city, province, postal_code, status, notes, access_info, tags, ai_context, pending_note, pending_note_source_job_id';

export async function fetchClients() {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return []; // Global Admin fallback

  const { data, error } = await supabase
    .from('clients')
    .select(SELECT_LIST)
    .eq('business_id', businessId)
    .is('deleted_at', null)
    .order('first_name', { ascending: true });
  if (error) throw error;
  return data ?? [];
}

// Company clients (Bill-To targets) for the job sheets' "Bill to" picker.
export async function fetchCompanyClients() {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return [];
  const { data, error } = await supabase
    .from('clients')
    .select('id, first_name, last_name, company_name')
    .eq('business_id', businessId)
    .not('company_name', 'is', null)
    .is('deleted_at', null)
    .order('company_name', { ascending: true });
  if (error) throw error;
  return (data ?? []).filter(c => (c.company_name ?? '').trim());
}

export async function fetchClientById(id) {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return null;

  const { data, error } = await supabase
    .from('clients')
    .select('*')
    .eq('id', id)
    .eq('business_id', businessId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function fetchClientByContact({ email, first_name, last_name, phone }) {
  const businessId = await getCurrentBusinessId();
  if (!businessId) return null;

  let query = supabase
    .from('clients')
    .select(SELECT_LIST)
    .eq('business_id', businessId)
    .is('deleted_at', null);

  if (email) {
    const { data: byEmail } = await query.eq('email', email).maybeSingle();
    if (byEmail) return byEmail;
  }

  if (!first_name || (!phone && !last_name)) return null;

  let nameQuery = supabase
    .from('clients')
    .select(SELECT_LIST)
    .eq('business_id', businessId)
    .eq('first_name', first_name)
    .is('deleted_at', null);
  if (last_name) nameQuery = nameQuery.eq('last_name', last_name);
  else nameQuery = nameQuery.is('last_name', null);
  if (!phone) {
    const { data: byNameNoPhone } = await nameQuery.is('phone', null).maybeSingle();
    return byNameNoPhone;
  }

  // Same person, different spelling of the number (+1647…, (647) …, 647-…) must match,
  // and rows saved before phone normalisation are in mixed formats — compare digits.
  const { data: sameName } = await nameQuery;
  const want = phoneDigits(phone);
  return (sameName || []).find(c => c.phone && phoneDigits(c.phone) === want) || null;
}

/**
 * Company clients (Bill-To): first_name is NOT NULL and holds the contact person. When
 * "This is a company" is on and the contact name is blank, save first_name = company_name
 * so the insert/update never fails. A blank company_name is stored as NULL (not a company).
 * Payloads that don't mention company_name are returned untouched.
 */
export function normalizeCompanyFields(payload) {
  if (!payload || !('company_name' in payload)) return payload;
  const company = String(payload.company_name ?? '').trim();
  const out = { ...payload, company_name: company || null };
  if (company && !String(out.first_name ?? '').trim()) out.first_name = company;
  return out;
}

export async function createClient(rawPayload) {
  const payload = normalizeCompanyFields(rawPayload);
  const businessId = await getCurrentBusinessId();
  if (!businessId) throw new Error('No active business — switch to a business viewpoint first');

  // Pre-check for duplicates
  const existing = await fetchClientByContact(payload);
  if (existing) {
    throw new Error(`A client with this ${(payload.email && existing.email === payload.email) ? 'email' : 'name/phone'} already exists.`);
  }

  const { data, error } = await supabase
    .from('clients')
    .insert({ ...payload, business_id: businessId })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function updateClient(id, rawPatch) {
  const patch = normalizeCompanyFields(rawPatch);
  const businessId = await getCurrentBusinessId();
  const { data, error } = await supabase
    .from('clients')
    .update(patch)
    .eq('id', id)
    .eq('business_id', businessId)
    .select()
    .single();
  if (error) throw error;
  assertWrote(data, 'updateClient');
  return data;
}

// Set (or clear, with null args) the single in-flight carry-forward note on a client.
// A second carried note from a DIFFERENT job before the first is consumed MERGES into it via
// summarizeCarriedNote() (2026-09-15 decision — silently replacing would lose whichever note
// completed first; she can edit what comes out on the next pre-fill). Falls back to a plain
// "\n\n" join if the AI call fails or AI is disabled — never blocks the completion flow.
// EXACT-repeat no-op guard: if this exact text was the last thing THIS job appended (verbatim
// tail match), skip the write — reachable via a partial-then-final payment re-triggering
// PostJobSheet's completion flow, or Admin's Revert-then-re-complete, with the checkbox still
// checked and the note untouched. Deliberately NOT a blind overwrite-on-same-job: if another
// job's note is still stacked ahead of this job's own segment (unconsumed), overwriting the
// whole field would silently delete it — the exact data-loss failure append exists to prevent,
// just triggered from a different angle. A same-job repeat with EDITED text still appends
// (a near-duplicate line, cosmetic, backspaceable) rather than risk deleting someone else's note.
export async function setPendingNote(clientId, noteText, sourceJobId) {
  if (noteText) {
    const businessId = await getCurrentBusinessId();
    const { data: existing, error: fetchError } = await supabase
      .from('clients')
      .select('pending_note, pending_note_source_job_id')
      .eq('id', clientId)
      .eq('business_id', businessId)
      .single();
    if (fetchError) throw fetchError;
    const prior = existing?.pending_note?.trim();
    const trimmedNote = noteText.trim();
    const sameSource = sourceJobId && existing?.pending_note_source_job_id === sourceJobId;
    if (sameSource && prior && prior.endsWith(trimmedNote)) return existing; // exact repeat, no-op
    if (prior) {
      try {
        noteText = await summarizeCarriedNote(clientId, prior, noteText);
      } catch (e) {
        console.warn('Carried-note summarization failed, falling back to plain join (non-fatal):', e);
        noteText = `${prior}\n\n${noteText}`;
      }
    }
  }
  return updateClient(clientId, {
    pending_note: noteText,
    pending_note_source_job_id: sourceJobId,
  });
}

// Soft delete (deleted_at) — never hard delete (per CLAUDE.md).
export async function softDeleteClient(id) {
  return updateClient(id, { deleted_at: new Date().toISOString() });
}

export async function hardDeleteClient(clientId) {
  const businessId = await getCurrentBusinessId();

  // A company that other clients' jobs are billed to (or that has its own invoices)
  // cannot be hard-deleted: the DB FK is ON DELETE RESTRICT, and the invoices are the
  // business's billing record. Check first so nothing is half-deleted. (Soft delete is fine.)
  const [{ count: billedJobs, error: billedErr }, { count: billedTemplates, error: tplErr }, { count: periodInvoices, error: invErr }] = await Promise.all([
    supabase.from('jobs').select('id', { count: 'exact', head: true })
      .eq('bill_to_client_id', clientId).eq('business_id', businessId),
    // job_templates.bill_to_client_id is also FK ON DELETE RESTRICT: a series defaulting to this company blocks the delete too.
    supabase.from('job_templates').select('id', { count: 'exact', head: true })
      .eq('bill_to_client_id', clientId).eq('business_id', businessId),
    supabase.from('invoices').select('id', { count: 'exact', head: true })
      .eq('client_id', clientId).eq('kind', 'period').eq('business_id', businessId),
  ]);
  if (billedErr) throw billedErr;
  if (tplErr) throw tplErr;
  if (invErr) throw invErr;
  if ((billedJobs ?? 0) > 0 || (billedTemplates ?? 0) > 0) {
    throw new Error("Can't delete this client: other clients' jobs are billed to them. Archive them instead, or move those jobs to a different Bill to first.");
  }
  if ((periodInvoices ?? 0) > 0) {
    throw new Error("Can't delete this client: they have period invoices. Archive them instead.");
  }

  const { data: jobs, error: jobsErr } = await supabase
    .from('jobs')
    .select('id')
    .eq('client_id', clientId)
    .eq('business_id', businessId);
  if (jobsErr) throw jobsErr;

  // Same protection from the service-client side: jobs sitting on a company's period
  // invoice are part of that invoice's record, so they can't be hard-deleted out from under it.
  const ownJobIds = (jobs ?? []).map(j => j.id);
  if (ownJobIds.length > 0) {
    const { data: links, error: linksErr } = await supabase.from('invoice_jobs')
      .select('invoice_id').in('job_id', ownJobIds).eq('business_id', businessId);
    if (linksErr) throw linksErr;
    const linkedInvoiceIds = [...new Set((links ?? []).map(l => l.invoice_id))];
    if (linkedInvoiceIds.length > 0) {
      const { count, error: kindErr } = await supabase.from('invoices').select('id', { count: 'exact', head: true })
        .in('id', linkedInvoiceIds).eq('kind', 'period').neq('status', 'Void').eq('business_id', businessId);
      if (kindErr) throw kindErr;
      if ((count ?? 0) > 0) {
        throw new Error("Can't delete this client: some of their jobs are on a company's invoice. Archive them instead.");
      }
    }
  }

  for (const job of jobs ?? []) {
    const { error: payErr } = await supabase.from('payments').delete().eq('job_id', job.id).eq('business_id', businessId);
    if (payErr) throw payErr;
    const { error: linkErr } = await supabase.from('invoice_jobs').delete().eq('job_id', job.id).eq('business_id', businessId);
    if (linkErr) throw linkErr;
    const { error: jobDelErr } = await supabase.from('jobs').delete().eq('id', job.id).eq('business_id', businessId);
    if (jobDelErr) throw jobDelErr;
  }
  const { error } = await supabase
    .from('clients')
    .delete()
    .eq('id', clientId)
    .eq('business_id', businessId);
  if (error) throw error;
}

