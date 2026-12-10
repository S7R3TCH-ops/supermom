import { OWNER_PERSON_ID, peopleOnJob } from './jobOwner';

// Per-person same-day conflict detector for Calendar.
// Groups non-cancelled jobs by each person in peopleOnJob(job), sorts each
// person's jobs by start time, and compares consecutive pairs within that
// person's own list so:
//  - two different people at the same time never clash,
//  - another person's job sitting in between never hides a clash,
//  - drive_to buffer applies only to the owner's own consecutive jobs
//    (helpers use the flat 60-minute buffer).
//
// Returns [{ a, b, minutes, driveMin, personId }].
export function findSameDayConflicts(jobsOnDay) {
  if (!Array.isArray(jobsOnDay) || jobsOnDay.length < 2) return [];

  const byPerson = new Map();
  for (const j of jobsOnDay) {
    if (!j || j.isCancelled || j.status === 'Cancelled' || j.job_status === 'Cancelled') continue;
    const people = peopleOnJob(j);
    for (const personId of people) {
      if (!byPerson.has(personId)) byPerson.set(personId, []);
      byPerson.get(personId).push(j);
    }
  }

  const out = [];
  const seenPairs = new Set();

  for (const [personId, list] of byPerson.entries()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((x, y) => new Date(x.start).getTime() - new Date(y.start).getTime());
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      const aEnd = new Date(a.end).getTime();
      const bStart = new Date(b.start).getTime();
      if (Number.isNaN(aEnd) || Number.isNaN(bStart)) continue;
      const gapMin = Math.round((bStart - aEnd) / 60000);
      const driveMin = personId === OWNER_PERSON_ID
        ? Math.round((b.raw?.ai_context?.drive_to?.durationValue ?? 0) / 60)
        : 0;
      const threshold = driveMin > 0 ? driveMin + 15 : 60;
      if (gapMin < threshold) {
        const pairKey = `${a.id}|${b.id}`;
        if (!seenPairs.has(pairKey)) {
          seenPairs.add(pairKey);
          out.push({ a, b, minutes: gapMin, driveMin, personId });
        }
      }
    }
  }

  return out;
}
