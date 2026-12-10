// The one rule for who is physically on a job: the owner, the assigned helpers, or both.
// Plain JS, shared by src/ and api/. Takes a job row or a display job, either way with
// `workers` (its job_workers rows) and `owner_attending`.
//
//   nobody assigned   -> always the owner's job, whatever owner_attending says
//   someone assigned  -> the owner goes only when owner_attending === true

export const OWNER_PERSON_ID = 'owner';

const workerIds = (job) => (job.workers ?? []).map(w => w.worker_id);

export function hasAssignedWorker(job) {
  return workerIds(job).length > 0;
}

/** True when the owner is going to this job. */
export function ownerAttends(job) {
  return !hasAssignedWorker(job) || job.owner_attending === true;
}

/** Ids of everyone on the job: helper ids, plus 'owner' when the owner goes. */
export function peopleOnJob(job) {
  return new Set([...workerIds(job), ...(ownerAttends(job) ? [OWNER_PERSON_ID] : [])]);
}

/** Ids of the people two jobs have in common. */
export function sharedPeople(jobA, jobB) {
  const b = peopleOnJob(jobB);
  return [...peopleOnJob(jobA)].filter(p => b.has(p));
}

/** What to store: an explicit yes/no with someone assigned, NULL with nobody. */
export function ownerAttendingValueForSave(hasWorker, ownerGoingToo) {
  return hasWorker ? Boolean(ownerGoingToo) : null;
}

/**
 * Owner mileage skips a job only on an explicit "not going": jobs from before the tick
 * existed (NULL) keep counting, so past totals don't move.
 */
export function countsForOwnerMileage(job) {
  return !hasAssignedWorker(job) || job.owner_attending !== false;
}
