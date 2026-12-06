// Service location + on-site contact (v0.13.126). Plain JS so the browser bundle and
// the Vercel functions in api/ share one source of truth.
//
// A job's "service location" is where the work actually happens when that is not the
// client's own address (second property, relative's house, a company's site). It is a
// snapshot object on jobs.service_location; NULL = use the client's address.
// Shape: { label, street, unit, city, province, postal_code, contact_name, contact_phone }
import { streetLine } from './address.js';

const FIELDS = ['label', 'street', 'unit', 'city', 'province', 'postal_code', 'contact_name', 'contact_phone'];
const ADDRESS_FIELDS = ['street', 'city', 'postal_code'];

const clean = (v) => String(v ?? '').trim();

/** True when the location carries any address or contact text worth storing. */
export function hasServiceLocation(loc) {
  if (!loc || typeof loc !== 'object') return false;
  return ['street', 'unit', 'city', 'postal_code', 'contact_name', 'contact_phone'].some(k => clean(loc[k]));
}

/** True when the location has enough address to navigate / put on a calendar. */
export function hasServiceAddress(loc) {
  if (!loc || typeof loc !== 'object') return false;
  return ADDRESS_FIELDS.some(k => clean(loc[k]));
}

/** Trim every field, drop empties; null when nothing is left (stores as NULL). */
export function normalizeServiceLocation(loc) {
  if (!hasServiceLocation(loc)) return null;
  const out = {};
  for (const k of FIELDS) {
    const v = clean(loc[k]);
    if (!v) continue;
    out[k] = k === 'postal_code' ? v.toUpperCase() : v;
  }
  return out;
}

/** "4-123 Main St, Georgetown, ON, L7G 1A1" - '' when there is no address text. */
export function serviceLocationAddress(loc) {
  if (!hasServiceAddress(loc)) return '';
  return [streetLine(loc.street, loc.unit), loc.city, loc.province, loc.postal_code]
    .map(clean).filter(Boolean).join(', ');
}

/** "Jane (416) 555-0100" style line, '' when there is no contact. */
export function serviceContactLine(loc) {
  if (!loc || typeof loc !== 'object') return '';
  return [clean(loc.contact_name), clean(loc.contact_phone)].filter(Boolean).join(' · ');
}

/**
 * Where the job really happens. Accepts raw rows or display jobs (`raw`).
 * `clientAddress` is the client's own address string (fallback).
 */
export function effectiveJobAddress(job, clientAddress = '') {
  const j = job && job.raw && typeof job.raw === 'object' ? job.raw : job;
  const own = serviceLocationAddress(j?.service_location);
  return own || clientAddress || '';
}

/** Same as the DB shape, from a saved client location (drops its `id`). */
export function snapshotFromSaved(saved) {
  if (!saved) return null;
  const { id: _id, ...rest } = saved;
  return normalizeServiceLocation(rest);
}

/** Cleans an array of saved client locations; ensures each has an id. */
export function normalizeSavedLocations(list, makeId = () => crypto.randomUUID()) {
  if (!Array.isArray(list)) return [];
  return list
    .map(l => {
      const n = normalizeServiceLocation(l);
      if (!n) return null;
      return { id: clean(l.id) || makeId(), ...n };
    })
    .filter(Boolean);
}

/** Short picker label for a saved location. */
export function savedLocationLabel(loc) {
  return clean(loc?.label) || serviceLocationAddress(loc) || 'Saved location';
}

/**
 * Service-location lines to print on an invoice/receipt (PDF + web, mirrored).
 * Only when the invoice's per-invoice switch (`show_service_address`, default off) is on.
 * Distinct addresses across the invoice's jobs, in job order; a job with no service
 * address of its own prints nothing. Each entry: "Label: address" or just the address.
 */
export function invoiceServiceLocations(invoice) {
  if (!invoice || !invoice.show_service_address) return [];
  const seen = new Set();
  const out = [];
  for (const ij of invoice.invoice_jobs || []) {
    const loc = ij?.jobs?.service_location;
    const addr = serviceLocationAddress(loc);
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    const label = clean(loc.label);
    out.push(label ? `${label}: ${addr}` : addr);
  }
  return out;
}

/** True when any job on the invoice has its own service address (decides if the switch is offered). */
export function invoiceHasServiceAddress(invoice) {
  return (invoice?.invoice_jobs || []).some(ij => hasServiceAddress(ij?.jobs?.service_location));
}
