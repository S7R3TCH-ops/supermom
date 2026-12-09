import { ownerAttends } from './jobOwner';

// Pure Home day-selection logic.
// - activeJob ("Happening now") and allDone count EVERY job today (the owner
//   still wraps up and tracks all jobs, including helper-only ones).
// - ownerTodayJobs filters to jobs the owner physically attends (used for all
//   Maps / drive-time / leave-by / GPS calls).
// - next (Next-up hero card) is the owner's own next job (ownerAttends only).
// - comingUpToday is all remaining upcoming Scheduled jobs today (excluding
//   activeJob and next), including helper-only jobs so a helper-only day shows
//   them plainly instead of an empty day or "All done".
export function selectHomeDay(todayJobs, now) {
  const list = Array.isArray(todayJobs) ? todayJobs : [];
  const ownerTodayJobs = list.filter(ownerAttends);

  const allDone = list.length > 0 && !list.some(j => j.status === 'Scheduled' || j.payment_status !== 'Paid');
  const activeJob = list.find(j => j.status === 'Scheduled' && j.ai_context?.clock_in_time != null) ?? null;

  const firstOwnerScheduled = ownerTodayJobs.find(j =>
    j.status === 'Scheduled' && j.payment_status !== 'Paid' && j.end > now
  ) ?? null;

  const next = (activeJob && firstOwnerScheduled?.id === activeJob.id)
    ? (ownerTodayJobs.find(j => j.status === 'Scheduled' && j.payment_status !== 'Paid' && j.id !== activeJob.id && j.end > now) ?? null)
    : firstOwnerScheduled;

  const comingUpToday = list.filter(j =>
    j.id !== activeJob?.id &&
    j.id !== next?.id &&
    j.end > now &&
    j.status === 'Scheduled'
  );

  const hasOnlyHelperJobsToday = !activeJob && !next && comingUpToday.length > 0;

  return {
    ownerTodayJobs,
    activeJob,
    next,
    comingUpToday,
    allDone,
    hasOnlyHelperJobsToday,
  };
}
