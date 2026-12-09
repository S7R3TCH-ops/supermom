import { describe, it, expect, vi } from 'vitest';
import { isNoteOpen, isNoteDone, isNoteOpenAnyAge, isNoteDoneAnyAge, NOTE_CARD_RECENT_DAYS, carryPreJobNote } from './noteState';

// Deterministic clock: 2026-12-06 12:00 Toronto.
const NOW = new Date('2026-12-06T17:00:00Z');
const base = { job_notes: 'Bring extra bins', notes_resolved_at: null };

describe('isNoteOpen', () => {
  it('true for a Scheduled job with a note and no resolved timestamp', () => {
    expect(isNoteOpen({ job_notes: 'Bring extra bins', job_status: 'Scheduled', notes_resolved_at: null })).toBe(true);
  });

  it('false once notes_resolved_at is set', () => {
    expect(isNoteOpen({ job_notes: 'Bring extra bins', job_status: 'Scheduled', notes_resolved_at: '2026-09-18T10:00:00Z' })).toBe(false);
  });

  it('false for a Completed job with no scheduled_date (cannot prove it is recent)', () => {
    expect(isNoteOpen({ job_notes: 'Bring extra bins', job_status: 'Completed', notes_resolved_at: null }, NOW)).toBe(false);
  });

  it('false for a Cancelled job', () => {
    expect(isNoteOpen({ job_notes: 'Bring extra bins', job_status: 'Cancelled', notes_resolved_at: null })).toBe(false);
  });

  it('false when job_notes is empty', () => {
    expect(isNoteOpen({ job_notes: '', job_status: 'Scheduled', notes_resolved_at: null })).toBe(false);
  });

  it('false when job_notes is whitespace only', () => {
    expect(isNoteOpen({ job_notes: '   ', job_status: 'Scheduled', notes_resolved_at: null })).toBe(false);
  });

  it('false when job_notes is null/undefined', () => {
    expect(isNoteOpen({ job_notes: null, job_status: 'Scheduled', notes_resolved_at: null })).toBe(false);
    expect(isNoteOpen({ job_status: 'Scheduled', notes_resolved_at: null })).toBe(false);
  });

  it('defensive on a null/undefined job', () => {
    expect(isNoteOpen(null)).toBe(false);
    expect(isNoteOpen(undefined)).toBe(false);
  });
});

describe('isNoteDone', () => {
  it('true for a Scheduled job with a note and a resolved timestamp', () => {
    expect(isNoteDone({ job_notes: 'Bring extra bins', job_status: 'Scheduled', notes_resolved_at: '2026-09-18T10:00:00Z' })).toBe(true);
  });

  it('false when still open (no resolved timestamp)', () => {
    expect(isNoteDone({ job_notes: 'Bring extra bins', job_status: 'Scheduled', notes_resolved_at: null })).toBe(false);
  });

  it('false for a Completed job with no scheduled_date', () => {
    expect(isNoteDone({ job_notes: 'Bring extra bins', job_status: 'Completed', notes_resolved_at: '2026-09-18T10:00:00Z' }, NOW)).toBe(false);
  });

  it('false when job_notes is empty', () => {
    expect(isNoteDone({ job_notes: '', job_status: 'Scheduled', notes_resolved_at: '2026-09-18T10:00:00Z' })).toBe(false);
  });

  it('defensive on a null/undefined job', () => {
    expect(isNoteDone(null)).toBe(false);
    expect(isNoteDone(undefined)).toBe(false);
  });
});

describe('Completed (wrapped) jobs on cards: 30-day cutoff', () => {
  const done = (date, extra = {}) => ({ ...base, job_status: 'Completed', scheduled_date: date, ...extra });

  it('cutoff constant is 30', () => {
    expect(NOTE_CARD_RECENT_DAYS).toBe(30);
  });

  it('open when wrapped today / yesterday', () => {
    expect(isNoteOpen(done('2026-12-06'), NOW)).toBe(true);
    expect(isNoteOpen(done('2026-12-05'), NOW)).toBe(true);
  });

  it('boundary: 30 days ago is open, 31 days ago is hidden', () => {
    expect(isNoteOpen(done('2026-11-06'), NOW)).toBe(true);
    expect(isNoteOpen(done('2026-11-05'), NOW)).toBe(false);
  });

  it('boundary uses the Toronto date, not UTC (late evening Toronto is already next day in UTC)', () => {
    const lateEvening = new Date('2026-12-07T03:00:00Z'); // 22:00 Dec 6 Toronto
    expect(isNoteOpen(done('2026-11-06'), lateEvening)).toBe(true);
    expect(isNoteOpen(done('2026-11-05'), lateEvening)).toBe(false);
  });

  it('old wrapped job with an uncleared note stays hidden on cards', () => {
    expect(isNoteOpen(done('2026-03-01'), NOW)).toBe(false);
    expect(isNoteDone(done('2026-03-01', { notes_resolved_at: '2026-03-02T10:00:00Z' }), NOW)).toBe(false);
  });

  it('cleared (notes_resolved_at set) recent wrapped job: not open, done', () => {
    const j = done('2026-12-01', { notes_resolved_at: '2026-12-02T10:00:00Z' });
    expect(isNoteOpen(j, NOW)).toBe(false);
    expect(isNoteDone(j, NOW)).toBe(true);
  });

  it('removing the note text clears the pill on a recent wrapped job', () => {
    expect(isNoteOpen(done('2026-12-01', { job_notes: '' }), NOW)).toBe(false);
    expect(isNoteOpen(done('2026-12-01', { job_notes: '   ' }), NOW)).toBe(false);
    expect(isNoteOpen(done('2026-12-01', { job_notes: null }), NOW)).toBe(false);
  });

  it('false for an unparseable scheduled_date', () => {
    expect(isNoteOpen(done('garbage'), NOW)).toBe(false);
    expect(isNoteOpen(done(null), NOW)).toBe(false);
  });

  it('Cancelled is never open or done, recent or not', () => {
    const j = { ...base, job_status: 'Cancelled', scheduled_date: '2026-12-05' };
    expect(isNoteOpen(j, NOW)).toBe(false);
    expect(isNoteDone({ ...j, notes_resolved_at: '2026-12-05T10:00:00Z' }, NOW)).toBe(false);
  });

  it('Scheduled has no date cutoff (past, today and future dates all open)', () => {
    const s = (date) => ({ ...base, job_status: 'Scheduled', scheduled_date: date });
    expect(isNoteOpen(s('2026-01-01'), NOW)).toBe(true);
    expect(isNoteOpen(s('2026-12-06'), NOW)).toBe(true);
    expect(isNoteOpen(s('2027-02-01'), NOW)).toBe(true);
    expect(isNoteOpen({ ...base, job_status: 'Scheduled' }, NOW)).toBe(true);
  });

  it('notes_resolved_at absent entirely (not just null) counts as not cleared', () => {
    expect(isNoteOpen({ job_notes: 'Bring extra bins', job_status: 'Scheduled' }, NOW)).toBe(true);
    expect(isNoteOpen({ job_notes: 'Bring extra bins', job_status: 'Completed', scheduled_date: '2026-12-01' }, NOW)).toBe(true);
    expect(isNoteDone({ job_notes: 'Bring extra bins', job_status: 'Completed', scheduled_date: '2026-12-01' }, NOW)).toBe(false);
  });

  it('defaults now to the current time when omitted', () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date());
    expect(isNoteOpen(done(today))).toBe(true);
    expect(isNoteOpen(done('2000-01-01'))).toBe(false);
  });
});

describe('isNoteOpenAnyAge / isNoteDoneAnyAge (job detail sheet: no cutoff)', () => {
  it('Completed of any age: open until cleared, then done', () => {
    const old = { ...base, job_status: 'Completed', scheduled_date: '2026-03-01' };
    expect(isNoteOpenAnyAge(old)).toBe(true);
    expect(isNoteDoneAnyAge(old)).toBe(false);
    const cleared = { ...old, notes_resolved_at: '2026-03-02T10:00:00Z' };
    expect(isNoteOpenAnyAge(cleared)).toBe(false);
    expect(isNoteDoneAnyAge(cleared)).toBe(true);
  });

  it('Completed with no scheduled_date still works', () => {
    expect(isNoteOpenAnyAge({ ...base, job_status: 'Completed' })).toBe(true);
  });

  it('Scheduled same as before; Cancelled/empty/null false', () => {
    expect(isNoteOpenAnyAge({ ...base, job_status: 'Scheduled' })).toBe(true);
    expect(isNoteOpenAnyAge({ ...base, job_status: 'Cancelled' })).toBe(false);
    expect(isNoteDoneAnyAge({ ...base, job_status: 'Cancelled', notes_resolved_at: 'x' })).toBe(false);
    expect(isNoteOpenAnyAge({ ...base, job_status: 'Completed', job_notes: ' ' })).toBe(false);
    expect(isNoteOpenAnyAge(null)).toBe(false);
    expect(isNoteDoneAnyAge(undefined)).toBe(false);
  });
});

describe('carryPreJobNote', () => {
  it('resolves the source job note once setPendingNote succeeds', async () => {
    const setPendingNote = vi.fn().mockResolvedValue(undefined);
    const setJobNoteResolved = vi.fn().mockResolvedValue(undefined);
    const warn = vi.fn();

    const res = await carryPreJobNote({
      clientId: 'c1',
      noteText: '  Bring extra bins  ',
      jobId: 'j1',
      setPendingNote,
      setJobNoteResolved,
      nowIso: () => '2026-12-09T12:00:00.000Z',
      warn,
    });

    expect(setPendingNote).toHaveBeenCalledWith('c1', 'Bring extra bins', 'j1');
    expect(setJobNoteResolved).toHaveBeenCalledWith('j1', '2026-12-09T12:00:00.000Z');
    expect(res).toEqual({ carried: true, resolved: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the source note open (does not resolve) when setPendingNote fails', async () => {
    const setPendingNote = vi.fn().mockRejectedValue(new Error('network down'));
    const setJobNoteResolved = vi.fn().mockResolvedValue(undefined);
    const warn = vi.fn();

    const res = await carryPreJobNote({
      clientId: 'c1',
      noteText: 'Bring extra bins',
      jobId: 'j1',
      setPendingNote,
      setJobNoteResolved,
      warn,
    });

    expect(setJobNoteResolved).not.toHaveBeenCalled();
    expect(res).toEqual({ carried: false, resolved: false });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('stays non-fatal when setJobNoteResolved fails after a successful carry', async () => {
    const setPendingNote = vi.fn().mockResolvedValue(undefined);
    const setJobNoteResolved = vi.fn().mockRejectedValue(new Error('db blip'));
    const warn = vi.fn();

    const res = await carryPreJobNote({
      clientId: 'c1',
      noteText: 'Bring extra bins',
      jobId: 'j1',
      setPendingNote,
      setJobNoteResolved,
      warn,
    });

    expect(res).toEqual({ carried: true, resolved: false });
    expect(warn).toHaveBeenCalledOnce();
  });
});
