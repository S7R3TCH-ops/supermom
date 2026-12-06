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

import { invoiceServiceLocations, invoiceHasServiceAddress } from './serviceLocation';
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
    expect(invoiceServiceLocations(inv(true))).toEqual(['Mom: 1 A, Acton', '2 B']);
  });
  it('offers the switch only when some job has an address', () => {
    expect(invoiceHasServiceAddress(inv(false))).toBe(true);
    expect(invoiceHasServiceAddress({ invoice_jobs: [{ jobs: { service_location: { contact_name: 'Jo' } } }] })).toBe(false);
  });
});
