// Home's live GPS drive times (`locationDrives`, keyed by job id) are paid Distance Matrix reads.
// Each entry remembers the address it was computed for, so an entry whose job has since moved
// is ignored (never shown as the drive to the new place) until a refetch replaces it.

/** Entries still valid for the jobs' current addresses. */
export function freshLiveDrives(drives, jobs) {
  const out = {};
  for (const j of jobs || []) {
    const d = drives?.[j.id];
    if (d && d.address === j.address) out[j.id] = d;
  }
  return out;
}

/** id -> address snapshot of the jobs, for comparing against the next render. */
export function addressSnapshot(jobs) {
  return Object.fromEntries((jobs || []).map(j => [j.id, j.address || '']));
}

/**
 * True when a job we already knew about now has a different address. A job appearing or
 * disappearing is NOT a change (no extra paid call for that), and neither is a status change.
 */
export function anyAddressChanged(prevSnapshot, jobs) {
  return (jobs || []).some(j => j.id in (prevSnapshot || {}) && prevSnapshot[j.id] !== (j.address || ''));
}
