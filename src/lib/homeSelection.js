import { ownerAttends } from './jobOwner';

// Pure Home day-selection logic.
// - allDone counts EVERY job today (the owner still wraps up helper-only ones).
// - ownerTodayJobs filters to jobs the owner physically attends (used for all
//   Maps / drive-time / leave-by / GPS calls).
// - next (Next-up hero card) is the owner's own next job (ownerAttends only).
// - comingUpToday is all remaining upcoming Scheduled jobs today (excluding
//   next), including helper-only jobs so a helper-only day shows
//   them plainly instead of an empty day or "All done".
export function selectHomeDay(todayJobs, now) {
  const ownerTodayJobs = todayJobs.filter(ownerAttends);

  const allDone = todayJobs.length > 0 && !todayJobs.some(j => j.status === 'Scheduled' || j.payment_status !== 'Paid');

  const next = ownerTodayJobs.find(j =>
    j.status === 'Scheduled' && j.payment_status !== 'Paid' && j.end > now
  ) ?? null;

  const comingUpToday = todayJobs.filter(j =>
    j.id !== next?.id &&
    j.end > now &&
    j.status === 'Scheduled'
  );

  return {
    ownerTodayJobs,
    next,
    comingUpToday,
    allDone,
  };
}
