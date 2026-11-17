// "Needs wrap-up": a job still marked Scheduled whose time has already passed
// (Sandra did it but never marked it Completed). Such a job is not "upcoming",
// so it must never show as a client's "Next" appointment.
//
// All "has it passed" maths is in business time (America/Toronto), never the
// browser's zone. `now` is injectable so tests are deterministic.
//
// Rule (matches Home's attentionItems so the labels agree with the briefing's
// "need wrapping up" count):
//  - timed job: passed once start + duration has ended (duration_est, else
//    estimated_hours, else 60 min)
//  - date-only job (no scheduled_time): passed once that calendar day is over
//    in Toronto

const TZ = 'America/Toronto';

type Fields = Record<string, unknown>;

// Accepts a raw DB row (job_status, scheduled_date/time, scheduled_at, duration_est,
// estimated_hours) or a display job (status + the row under `raw`).
export type WrapUpJobLike = object;

// YYYY-MM-DD for the given instant in Toronto ('en-CA' formats ISO-style).
function torontoDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

export function isWrapUpDue(job: WrapUpJobLike | null | undefined, now: Date = new Date()): boolean {
  if (!job) return false;
  const j = job as Fields;
  const raw = (j.raw ?? null) as Fields | null;
  // Raw DB rows carry job_status; display jobs carry status + the row under raw.
  const pick = (k: string): unknown => j[k] ?? raw?.[k];
  const status = (pick('job_status') ?? pick('status')) as string | null | undefined;
  if (status !== 'Scheduled') return false;

  const startIso = pick('scheduled_at') as string | null | undefined;
  const start = startIso ? new Date(startIso) : null;
  const startOk = !!start && !Number.isNaN(start.getTime());

  const hasTime = !!pick('scheduled_time');
  if (!hasTime) {
    const day = (pick('scheduled_date') as string | null | undefined) || (startOk ? torontoDate(start as Date) : null);
    if (!day) return false;
    return day < torontoDate(now);
  }

  if (!startOk) return false;
  const durMin = Number(pick('duration_est')) || Math.round(Number(pick('estimated_hours')) * 60) || 60;
  return (start as Date).getTime() + durMin * 60000 < now.getTime();
}
