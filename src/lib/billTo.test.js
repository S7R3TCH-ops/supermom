import { describe, it, expect } from 'vitest';
import {
  billingClientId, isBilledElsewhere, normalizeBillTo, billedToFilter,
  addDaysToDateStr, periodInvoiceDueDate,
} from './billTo';

describe('billingClientId', () => {
  it('is the service client when there is no bill-to', () => {
    expect(billingClientId({ client_id: 'katie', bill_to_client_id: null })).toBe('katie');
    expect(billingClientId({ client_id: 'katie' })).toBe('katie');
  });
  it('is the bill-to client when set', () => {
    expect(billingClientId({ client_id: 'katie', bill_to_client_id: 'co' })).toBe('co');
  });
  it('reads the raw row of a display job', () => {
    expect(billingClientId({ client_id: 'katie', raw: { client_id: 'katie', bill_to_client_id: 'co' } })).toBe('co');
  });
  it('handles missing jobs', () => {
    expect(billingClientId(null)).toBeNull();
    expect(billingClientId({})).toBeNull();
  });
});

describe('isBilledElsewhere', () => {
  it('only true when bill-to differs from the service client', () => {
    expect(isBilledElsewhere({ client_id: 'a', bill_to_client_id: 'b' })).toBe(true);
    expect(isBilledElsewhere({ client_id: 'a', bill_to_client_id: null })).toBe(false);
    expect(isBilledElsewhere({ client_id: 'a', bill_to_client_id: 'a' })).toBe(false);
    expect(isBilledElsewhere(null)).toBe(false);
  });
});

describe('normalizeBillTo', () => {
  it('stores NULL for empty or same-as-client', () => {
    expect(normalizeBillTo('', 'a')).toBeNull();
    expect(normalizeBillTo(undefined, 'a')).toBeNull();
    expect(normalizeBillTo('a', 'a')).toBeNull();
    expect(normalizeBillTo('b', 'a')).toBe('b');
  });
});

describe('billedToFilter', () => {
  it('matches own un-billed-elsewhere jobs or jobs billed to the client', () => {
    expect(billedToFilter('X')).toBe('and(client_id.eq.X,bill_to_client_id.is.null),bill_to_client_id.eq.X');
  });
});

describe('date math', () => {
  it('adds days across month and year boundaries', () => {
    expect(addDaysToDateStr('2026-11-01', 15)).toBe('2026-11-16');
    expect(addDaysToDateStr('2026-12-25', 15)).toBe('2027-01-09');
    expect(addDaysToDateStr('2028-02-20', 15)).toBe('2028-03-06');
  });
  it('period invoices are Net 15', () => {
    expect(periodInvoiceDueDate('2026-11-01')).toBe('2026-11-16');
  });
});
