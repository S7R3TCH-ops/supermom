// Job-note visibility v3 — derives whether a job's pre-job note (job_notes) is
// still an open action item or already handled. Pure, takes the raw jobs-row
// shape only (job_notes, job_status, notes_resolved_at, scheduled_date) —
// JobDetailSheet and PostJobSheet already hold raw-decorated rows and pass
// `job` directly; Home's hero cards and JobCard hold DisplayJob and pass
// `job.raw`. No dual-shape normalizing here (design doc §3.1).
//
// A note is "open" (shows the NOTE pill) until it is cleared: the text is
// removed, or Done is ticked (notes_resolved_at set). Cancelled jobs never
// show it. The pill follows the note onto every job CARD, scheduled or wrapped
// (Joel 2026-12-06: "I want the notes on all job cards whether scheduled or
// wrapped until the note is cleared"):
//  - Scheduled: open with no date cutoff.
//  - Completed (wrapped): open only while the job's scheduled_date is within
//    NOTE_CARD_RECENT_DAYS of today (Toronto). Without the cutoff, prod's 26
//    old wrapped jobs with never-cleared notes (only 1 within 30 days) would
//    flood the cards. isNoteOpen/isNoteDone apply the cutoff; they are the
//    CARD rule.
//  - The job detail sheet always shows the note and lets her clear it at any
//    age, so it uses isNoteOpenAnyAge / isNoteDoneAnyAge (no cutoff).
//
// PostJobSheet's wrap-up gate must stay Scheduled-only; it checks job_status
// itself and must not rely on isNoteOpen for that.

export const NOTE_CARD_RECENT_DAYS = 30;

const TZ = 'America/Toronto';
const DAY_MS = 86400000;

// YYYY-MM-DD for the given instant in Toronto ('en-CA' formats ISO-style).
function torontoDate(d) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
}

// Whole days from a YYYY-MM-DD job date to today's Toronto date (0 = today,
// positive = in the past). null when the job date is missing/unparseable.
function daysAgo(scheduledDate, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(scheduledDate ?? ''));
  const t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(torontoDate(now));
  if (!m || !t) return null;
  const job = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const today = Date.UTC(+t[1], +t[2] - 1, +t[3]);
  return Math.round((today - job) / DAY_MS);
}

function hasNote(job) {
  return !!job?.job_notes?.trim();
}

// Scheduled, or Completed within the card cutoff.
function showsOnCards(job, now) {
  if (job?.job_status === 'Scheduled') return true;
  if (job?.job_status === 'Completed') {
    const d = daysAgo(job?.scheduled_date, now);
    return d !== null && d <= NOTE_CARD_RECENT_DAYS;
  }
  return false;
}

function isActiveStatus(job) {
  return job?.job_status === 'Scheduled' || job?.job_status === 'Completed';
}

// Card rule (30-day cutoff on Completed).
export function isNoteOpen(job, now = new Date()) {
  return hasNote(job) && showsOnCards(job, now) && !job?.notes_resolved_at;
}

export function isNoteDone(job, now = new Date()) {
  return hasNote(job) && showsOnCards(job, now) && !!job?.notes_resolved_at;
}

// Sheet rule (no age cutoff): Scheduled or Completed, any age.
export function isNoteOpenAnyAge(job) {
  return hasNote(job) && isActiveStatus(job) && !job?.notes_resolved_at;
}

export function isNoteDoneAnyAge(job) {
  return hasNote(job) && isActiveStatus(job) && !!job?.notes_resolved_at;
}

// Carry a pre-job note forward onto the client, then mark it resolved on the
// source job so the same NOTE pill doesn't show on both jobs. If carrying
// fails, leave the source note open so nothing is lost. Both writes are
// non-fatal so payment recording is never blocked.
export async function carryPreJobNote({
  clientId,
  noteText,
  jobId,
  setPendingNote,
  setJobNoteResolved,
  nowIso = () => new Date().toISOString(),
  warn = console.warn,
}) {
  const trimmed = noteText?.trim();
  if (!trimmed || !clientId) return { carried: false, resolved: false };
  try {
    await setPendingNote(clientId, trimmed, jobId);
  } catch (e) {
    warn('setPendingNote (pre-job note carry) failed (non-fatal — payment already recorded):', e);
    return { carried: false, resolved: false };
  }
  try {
    await setJobNoteResolved(jobId, nowIso());
    return { carried: true, resolved: true };
  } catch (e) {
    warn('setJobNoteResolved (after pre-job note carry) failed (non-fatal — note already carried):', e);
    return { carried: true, resolved: false };
  }
}
