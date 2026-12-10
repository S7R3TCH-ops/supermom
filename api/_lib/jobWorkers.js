// Helpers assigned to each job: { [jobId]: [{ worker_id, name, person_type }] }.
// Two plain queries, no PostgREST embed. Never throws: on an error it logs and returns {},
// so callers treat every job as the owner's (the alert or brief still goes out).
export async function loadWorkersByJob(sb, businessId, jobIds) {
  if (!jobIds.length) return {};
  try {
    const { data: assigns, error: aErr } = await sb
      .from('job_workers')
      .select('job_id, worker_id')
      .eq('business_id', businessId)
      .in('job_id', jobIds);
    if (aErr) throw new Error(aErr.message);
    const workerIds = [...new Set((assigns ?? []).map(a => a.worker_id))];
    if (!workerIds.length) return {};
    const { data: ws, error: wErr } = await sb
      .from('workers')
      .select('id, name, person_type')
      .eq('business_id', businessId)
      .in('id', workerIds);
    if (wErr) throw new Error(wErr.message);
    const byId = new Map((ws ?? []).map(w => [w.id, w]));
    const byJob = {};
    for (const { job_id, worker_id } of assigns) {
      const w = byId.get(worker_id);
      (byJob[job_id] ??= []).push({ worker_id, name: String(w?.name ?? '').trim(), person_type: w?.person_type ?? null });
    }
    return byJob;
  } catch (err) {
    console.error(`[job-workers] lookup failed for business ${businessId}:`, err);
    return {};
  }
}
