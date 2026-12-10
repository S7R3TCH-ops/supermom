import { describe, it, expect } from 'vitest';
import {
  deriveTitle,
  isActiveRequest,
  getFinishedCutoffDate,
  sortNeedsAttentionRequests,
  getAdminStatusPill,
  ADMIN_STATUS_PILLS,
  FINISHED_AUTO_HIDE_MS,
} from './requestFormatting';

describe('deriveTitle', () => {
  it('uses the first line when the body has multiple lines', () => {
    expect(deriveTitle('Invoice total looks wrong\nafter a partial payment')).toBe('Invoice total looks wrong');
  });

  it('uses the whole body when it is a single short line', () => {
    expect(deriveTitle('Add dark mode to the invoice PDF')).toBe('Add dark mode to the invoice PDF');
  });

  it('truncates a long single-line body to 80 chars with an ellipsis', () => {
    const long = 'a'.repeat(120);
    const title = deriveTitle(long);
    expect(title.length).toBe(80);
    expect(title.endsWith('…')).toBe(true);
  });

  it('falls back to "Untitled" for empty input', () => {
    expect(deriveTitle('')).toBe('Untitled');
    expect(deriveTitle('   ')).toBe('Untitled');
  });

  it('trims surrounding whitespace', () => {
    expect(deriveTitle('  Something broke  \n\nmore detail')).toBe('Something broke');
  });
});

describe('active vs finished request categorization', () => {
  it('categorizes new, triaged, and planned as active', () => {
    expect(isActiveRequest('new')).toBe(true);
    expect(isActiveRequest('triaged')).toBe(true);
    expect(isActiveRequest('planned')).toBe(true);
    expect(isActiveRequest('done')).toBe(false);
    expect(isActiveRequest('declined')).toBe(false);

    expect(isActiveRequest({ status: 'new' })).toBe(true);
    expect(isActiveRequest({ status: 'done' })).toBe(false);
  });
});

describe('getFinishedCutoffDate', () => {
  it('is 72 hours before now', () => {
    expect(getFinishedCutoffDate(new Date('2026-09-29T12:00:00.000Z'))).toBe('2026-09-26T12:00:00.000Z');
  });
});

describe('sortNeedsAttentionRequests', () => {
  it('sorts new first, then triaged, then planned, then oldest-first within status', () => {
    const reqs = [
      { id: 'p2', status: 'planned', created_at: '2026-09-25T10:00:00Z' },
      { id: 't2', status: 'triaged', created_at: '2026-09-26T12:00:00Z' },
      { id: 'n2', status: 'new', created_at: '2026-09-28T14:00:00Z' },
      { id: 'n1', status: 'new', created_at: '2026-09-27T08:00:00Z' }, // older new
      { id: 't1', status: 'triaged', created_at: '2026-09-24T09:00:00Z' }, // older triaged
      { id: 'p1', status: 'planned', created_at: '2026-09-20T11:00:00Z' }, // older planned
    ];

    const sorted = sortNeedsAttentionRequests(reqs);
    expect(sorted.map(r => r.id)).toEqual(['n1', 'n2', 't1', 't2', 'p1', 'p2']);
  });
});

describe('getAdminStatusPill', () => {
  it('maps each status to the designated pill label and styling', () => {
    expect(getAdminStatusPill('new').label).toBe('New');
    expect(getAdminStatusPill('triaged').label).toBe('Triaged');
    expect(getAdminStatusPill('planned').label).toBe('Planned');
    expect(getAdminStatusPill('done').label).toBe('✓ Done');
    expect(getAdminStatusPill('declined').label).toBe('Declined');
  });

  it('provides fallback for unknown status', () => {
    const fallback = getAdminStatusPill('custom_status');
    expect(fallback.label).toBe('custom_status');
    expect(fallback.bg).toBeDefined();
  });
});
