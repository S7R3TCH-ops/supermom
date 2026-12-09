import { describe, it, expect } from 'vitest';
import { getBriefingMessage } from './briefingMessages';

const BASE = {
  allDone: false,
  activeJob: null,
  next: null,
  now: new Date('2026-12-09T14:00:00'),
  todayJobs: [],
  persona: 'default',
  firstName: 'Alex',
};

describe('getBriefingMessage — wrap-up attention grammar', () => {
  it('uses singular verb and pronoun for 1 job needing wrap-up', () => {
    expect(getBriefingMessage({ ...BASE, attentionItemCount: 1 }))
      .toBe("1 job needs wrapping up. Let's tidy that out.");
  });

  it('uses plural noun, verb, and pronoun for 2+ jobs needing wrap-up', () => {
    expect(getBriefingMessage({ ...BASE, attentionItemCount: 2 }))
      .toBe("2 jobs need wrapping up. Let's tidy those out.");
    expect(getBriefingMessage({ ...BASE, attentionItemCount: 5 }))
      .toBe("5 jobs need wrapping up. Let's tidy those out.");
  });
});
