// Single source of truth for who is physically on a job (owner vs assigned
// helpers / wingmoms). Plain JS so both src/ and api/ can import it.
//
// Rules:
//  - Nobody assigned -> owner ALWAYS attends (whatever owner_attending says).
//  - Someone assigned -> owner attends ONLY when owner_attending === true;
//    false or NULL/undefined means helper-only.
//  - Finance mileage: counts for the owner UNLESS someone is assigned AND
//    owner_attending === false explicitly (legacy NULL rows keep counting).
//
// Accepts raw DB rows (job_workers / workers / worker_id / owner_attending)
// or decorated display jobs (top-level fields or under `raw`).

export const OWNER_PERSON_ID = 'owner';

function unwrapRaw(job) {
  return job?.raw && typeof job.raw === 'object' ? job.raw : null;
}

function readOwnerAttending(job) {
  if (!job || typeof job !== 'object') return null;
  if ('owner_attending' in job && job.owner_attending !== undefined) {
    return job.owner_attending;
  }
  const raw = unwrapRaw(job);
  if (raw && 'owner_attending' in raw && raw.owner_attending !== undefined) {
    return raw.owner_attending;
  }
  return null;
}

function collectWorkerIdsFrom(obj, out) {
  if (!obj || typeof obj !== 'object') return;
  for (const listKey of ['workers', 'job_workers', 'worker_ids']) {
    const arr = obj[listKey];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        out.add(item.trim());
      } else if (item && typeof item === 'object') {
        const id = item.worker_id ?? item.id;
        if (typeof id === 'string' && id.trim()) out.add(id.trim());
      }
    }
  }
  if (typeof obj.worker_id === 'string' && obj.worker_id.trim()) {
    out.add(obj.worker_id.trim());
  }
}

/** Deduplicated list of assigned worker IDs on a raw or display job. */
export function assignedWorkerIds(job) {
  if (!job || typeof job !== 'object') return [];
  const ids = new Set();
  collectWorkerIdsFrom(job, ids);
  collectWorkerIdsFrom(unwrapRaw(job), ids);
  return [...ids];
}

function fallbackWorkerName(job) {
  const raw = unwrapRaw(job);
  const name = job?.worker_name ?? raw?.worker_name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/** True when at least one worker/helper is assigned to this job. */
export function hasAssignedWorker(job) {
  if (!job || typeof job !== 'object') return false;
  if (assignedWorkerIds(job).length > 0) return true;
  return fallbackWorkerName(job) !== null;
}

/**
 * True when the business owner is physically attending this job.
 *  - Nobody assigned -> always true (regardless of owner_attending).
 *  - Someone assigned -> true ONLY when owner_attending === true.
 */
export function ownerAttends(job) {
  if (!job || typeof job !== 'object') return false;
  if (!hasAssignedWorker(job)) return true;
  return readOwnerAttending(job) === true;
}

/**
 * Set of person IDs on this job: each assigned worker's ID plus 'owner'
 * whenever ownerAttends(job) is true.
 */
export function peopleOnJob(job) {
  const people = new Set();
  if (!job || typeof job !== 'object') return people;
  const workerIds = assignedWorkerIds(job);
  for (const id of workerIds) people.add(id);
  if (workerIds.length === 0) {
    const name = fallbackWorkerName(job);
    if (name) people.add(`name:${name.toLowerCase()}`);
  }
  if (ownerAttends(job)) people.add(OWNER_PERSON_ID);
  return people;
}

/** Array of person IDs present on both jobs (empty if disjoint). */
export function sharedPeople(jobA, jobB) {
  const a = peopleOnJob(jobA);
  const b = peopleOnJob(jobB);
  const shared = [];
  for (const p of a) {
    if (b.has(p)) shared.push(p);
  }
  return shared;
}

/** True when two jobs share at least one person (owner or any assigned worker). */
export function sharesPerson(jobA, jobB) {
  return sharedPeople(jobA, jobB).length > 0;
}

/**
 * DB value to persist on save:
 *  - Someone assigned -> explicit boolean (true or false).
 *  - Nobody assigned  -> null.
 */
export function ownerAttendingValueForSave(hasWorker, ownerGoingToo) {
  return hasWorker ? Boolean(ownerGoingToo) : null;
}

/**
 * Whether this job counts toward the owner's Finance mileage total.
 * Returns false ONLY when someone is assigned AND owner_attending === false
 * explicitly, so legacy NULL rows keep counting.
 */
export function countsForOwnerMileage(job) {
  if (!job || typeof job !== 'object') return false;
  if (!hasAssignedWorker(job)) return true;
  return readOwnerAttending(job) !== false;
}
