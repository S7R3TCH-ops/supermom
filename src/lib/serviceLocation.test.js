import { describe, it, expect } from 'vitest';
import {
  hasServiceLocation, normalizeServiceLocation, serviceLocationAddress, serviceContactLine,
  effectiveJobAddress, snapshotFromSaved, normalizeSavedLocations, savedLocationLabel,
} from './serviceLocation';

describe('serviceLocation', () => {
  it('treats empty / whitespace objects as no location', () => {
    expect(hasServiceLocation(null)).toBe(false);
    expect(hasServiceLocation({ street: '  ', contact_name: '' })).toBe(false);
    expect(normalizeServiceLocation({ street: ' ' })).toBeNull();
  });
  it('trims, drops empties and uppercases the postal code', () => {
    expect(normalizeServiceLocation({ street: ' 1 Elm ', city: '', postal_code: 'l7g 1a1', contact_name: ' Jo ' }))
      .toEqual({ street: '1 Elm', postal_code: 'L7G 1A1', contact_name: 'Jo' });
  });
  it('formats the address with unit', () => {
    expect(serviceLocationAddress({ street: '1 Elm', unit: '4', city: 'Acton', province: 'ON', postal_code: 'L7J' }))
      .toBe('4-1 Elm, Acton, ON, L7J');
  });
  it('returns empty address for a contact-only location', () => {
    expect(serviceLocationAddress({ contact_name: 'Jo' })).toBe('');
  });
  it('formats the contact line', () => {
    expect(serviceContactLine({ contact_name: 'Jo', contact_phone: '416' })).toBe('Jo · 416');
    expect(serviceContactLine({ contact_phone: '416' })).toBe('416');
    expect(serviceContactLine(null)).toBe('');
  });
  it('effectiveJobAddress prefers the service address, falls back to the client, reads display jobs', () => {
    const loc = { street: '9 Oak', city: 'Acton' };
    expect(effectiveJobAddress({ service_location: loc }, 'Client St')).toBe('9 Oak, Acton');
    expect(effectiveJobAddress({ raw: { service_location: loc } }, 'Client St')).toBe('9 Oak, Acton');
    expect(effectiveJobAddress({ service_location: null }, 'Client St')).toBe('Client St');
    // contact-only override keeps the client's address for navigation
    expect(effectiveJobAddress({ service_location: { contact_name: 'Jo' } }, 'Client St')).toBe('Client St');
  });
  it('snapshotFromSaved drops the id', () => {
    expect(snapshotFromSaved({ id: 'x', label: 'Mom', street: '1 A' })).toEqual({ label: 'Mom', street: '1 A' });
    expect(snapshotFromSaved(null)).toBeNull();
  });
  it('normalizeSavedLocations keeps ids, assigns missing ones, drops empties', () => {
    const out = normalizeSavedLocations([{ id: 'a', street: '1' }, { street: '2' }, { street: '' }], () => 'new');
    expect(out).toEqual([{ id: 'a', street: '1' }, { id: 'new', street: '2' }]);
    expect(normalizeSavedLocations(null)).toEqual([]);
  });
  it('labels saved locations', () => {
    expect(savedLocationLabel({ label: 'Mom', street: '1' })).toBe('Mom');
    expect(savedLocationLabel({ street: '1 A' })).toBe('1 A');
  });
});

import { invoiceServiceLocations, invoiceHasServiceAddress, redactInvoiceServiceLocations, sameServiceLocation, serviceLocationPatch } from './serviceLocation';
describe('invoice service locations', () => {
  const inv = (on) => ({
    show_service_address: on,
    invoice_jobs: [
      { jobs: { service_location: { label: 'Mom', street: '1 A', city: 'Acton' } } },
      { jobs: { service_location: { street: '1 A', city: 'Acton' } } },
      { jobs: { service_location: null } },
      { jobs: { service_location: { street: '2 B' } } },
    ],
  });
  it('prints nothing unless the switch is on', () => {
    expect(invoiceServiceLocations(inv(false))).toEqual([]);
    expect(invoiceServiceLocations({ invoice_jobs: inv(true).invoice_jobs })).toEqual([]);
  });
  it('lists distinct addresses, skips jobs without one', () => {
    expect(invoiceServiceLocations(inv(true))).toEqual(['1 A, Acton', '2 B']); // address only, never the private label
  });
  it('offers the switch only when some job has an address', () => {
    expect(invoiceHasServiceAddress(inv(false))).toBe(true);
    expect(invoiceHasServiceAddress({ invoice_jobs: [{ jobs: { service_location: { contact_name: 'Jo' } } }] })).toBe(false);
  });
});

describe('public invoice redaction', () => {
  const loc = { label: 'PRIVATE-LABEL', street: '1 A', unit: '4', city: 'Acton', province: 'ON', postal_code: 'L7J 1A1', contact_name: 'PRIVATE-NAME', contact_phone: '+15555550142', id: 'saved-1' };
  const inv = (on) => ({
    id: 'inv-1', show_service_address: on,
    invoice_jobs: [
      { job_id: 'j1', jobs: { id: 'j1', service_name: 'Clean', service_location: { ...loc } } },
      { job_id: 'j2', jobs: { id: 'j2', service_name: 'Clean', service_location: { contact_name: 'PRIVATE-NAME', contact_phone: '+15555550142' } } },
      { job_id: 'j3', jobs: { id: 'j3', service_location: null } },
      { job_id: 'j4', jobs: null },
    ],
  });
  const noSecrets = (out) => expect(JSON.stringify(out)).not.toMatch(/PRIVATE|5555550142|saved-1|contact_/);

  it('switch off: no service_location on any job, but the owner still learns an address exists', () => {
    const out = redactInvoiceServiceLocations(inv(false));
    noSecrets(out);
    expect(out.invoice_jobs.every(ij => !ij.jobs || !('service_location' in ij.jobs))).toBe(true);
    expect(out.has_service_address).toBe(true);
    expect(out.invoice_jobs[0].jobs.service_name).toBe('Clean');
  });
  it('switch on: address fields only, contact-only location becomes none', () => {
    const out = redactInvoiceServiceLocations(inv(true));
    noSecrets(out);
    expect(out.invoice_jobs[0].jobs.service_location).toEqual({ street: '1 A', unit: '4', city: 'Acton', province: 'ON', postal_code: 'L7J 1A1' });
    expect('service_location' in out.invoice_jobs[1].jobs).toBe(false);
    expect(out.invoice_jobs[3].jobs).toBeNull();
    expect(out.has_service_address).toBe(true);
    // the printed lines still work from the redacted copy
    expect(invoiceServiceLocations(out)).toEqual(['4-1 A, Acton, ON, L7J 1A1']);
  });
  it('has_service_address is false when no job has an address, and wins over rows when present', () => {
    expect(redactInvoiceServiceLocations({ invoice_jobs: [{ jobs: { service_location: { contact_name: 'x' } } }] }).has_service_address).toBe(false);
    expect(invoiceHasServiceAddress({ has_service_address: true, invoice_jobs: [] })).toBe(true);
  });
  it('does not mutate its input', () => {
    const src = inv(false);
    redactInvoiceServiceLocations(src);
    expect(src.invoice_jobs[0].jobs.service_location.label).toBe('PRIVATE-LABEL');
  });
});

describe('sameServiceLocation', () => {
  it('ignores whitespace/empties, notices any real change incl. contact', () => {
    expect(sameServiceLocation(null, { street: ' ' })).toBe(true);
    expect(sameServiceLocation({ street: '1 A ', city: 'X' }, { city: 'X', street: '1 A' })).toBe(true);
    expect(sameServiceLocation({ street: '1 A' }, { street: '2 A' })).toBe(false);
    expect(sameServiceLocation({ street: '1 A' }, { street: '1 A', contact_name: 'Jo' })).toBe(false);
    expect(sameServiceLocation(null, { street: '1 A' })).toBe(false);
  });
});

describe('serviceLocationPatch', () => {
  it('omits service_location when unchanged (a series price edit must not touch siblings)', () => {
    expect(serviceLocationPatch({ street: '1 A' }, { street: '1 A' })).toEqual({});
    expect(serviceLocationPatch(null, null)).toEqual({});
    expect(serviceLocationPatch({ street: ' ' }, null)).toEqual({});
  });
  it('includes it when changed or cleared', () => {
    expect(serviceLocationPatch({ street: '2 B' }, { street: '1 A' })).toEqual({ service_location: { street: '2 B' } });
    expect(serviceLocationPatch(null, { street: '1 A' })).toEqual({ service_location: null });
    expect(serviceLocationPatch({ street: '1 A', contact_name: 'Jo' }, { street: '1 A' })).toEqual({ service_location: { street: '1 A', contact_name: 'Jo' } });
  });
});

import { contactAfterPick } from './serviceLocation';
describe('contactAfterPick', () => {
  const momsPlace = { id: 'a', street: '1 A', contact_name: 'Pat', contact_phone: '+15555550142' };
  const noContactPlace = { id: 'b', street: '2 B' };
  it('choosing a saved place with a contact takes its name and phone as a pair', () => {
    expect(contactAfterPick({ contact_name: 'Typed', contact_phone: '' }, null, momsPlace)).toEqual({ contact_name: 'Pat', contact_phone: '+15555550142' });
    expect(contactAfterPick({ contact_name: 'Old', contact_phone: '+15555550199' }, null, { ...momsPlace, contact_phone: '' })).toEqual({ contact_name: 'Pat', contact_phone: '' });
  });
  it('leaving a saved place drops the contact that came from it', () => {
    expect(contactAfterPick({ contact_name: 'Pat', contact_phone: '+15555550142' }, momsPlace, null)).toEqual({ contact_name: '', contact_phone: '' });
    expect(contactAfterPick({ contact_name: 'Pat', contact_phone: '+15555550142' }, momsPlace, noContactPlace)).toEqual({ contact_name: '', contact_phone: '' });
  });
  it('keeps a contact the user typed themselves', () => {
    expect(contactAfterPick({ contact_name: 'Sam', contact_phone: '' }, momsPlace, null)).toEqual({ contact_name: 'Sam', contact_phone: '' });
    expect(contactAfterPick({ contact_name: 'Sam', contact_phone: '+15555550177' }, noContactPlace, null)).toEqual({ contact_name: 'Sam', contact_phone: '+15555550177' });
    expect(contactAfterPick(null, null, null)).toEqual({ contact_name: '', contact_phone: '' });
  });
});
