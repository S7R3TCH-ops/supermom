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
 * Distinct addresses across the invoice's jobs, by job date; a job with no service
 * address of its own prints nothing. Address only: the private label ("Mom's house")
 * and the on-site contact never print.
 */
export function invoiceServiceLocations(invoice) {
  if (!invoice || !invoice.show_service_address) return [];
  const seen = new Set();
  const out = [];
  const byDate = [...(invoice.invoice_jobs || [])]
    .sort((a, b) => String(a?.jobs?.scheduled_date ?? '').localeCompare(String(b?.jobs?.scheduled_date ?? '')));
  for (const ij of byDate) {
    const addr = serviceLocationAddress(ij?.jobs?.service_location);
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    out.push(addr);
  }
  return out;
}

/**
 * True when any job on the invoice has its own service address (decides if the switch is
 * offered). The public JSON read strips locations, so it sends the answer as the
 * address-free boolean `has_service_address`; that wins when present.
 */
export function invoiceHasServiceAddress(invoice) {
  if (typeof invoice?.has_service_address === 'boolean') return invoice.has_service_address;
  return (invoice?.invoice_jobs || []).some(ij => hasServiceAddress(ij?.jobs?.service_location));
}

const PUBLIC_ADDRESS_FIELDS = ['street', 'unit', 'city', 'province', 'postal_code'];

/**
 * Public-read redaction for GET /api/invoice?format=json (unauthenticated, id is the only
 * input). Returns a copy of the invoice where each job's `service_location` is:
 *   - dropped when the invoice's switch is off,
 *   - reduced to address fields when it is on (never label, contact_*, or an id).
 * `has_service_address` (a plain boolean, computed from the raw rows first) tells the owner
 * UI whether to offer the tick without exposing any location text.
 */
export function redactInvoiceServiceLocations(invoice) {
  if (!invoice) return invoice;
  const has = invoiceHasServiceAddress(invoice);
  const show = !!invoice.show_service_address;
  const invoice_jobs = (invoice.invoice_jobs || []).map(ij => {
    if (!ij || !ij.jobs) return ij;
    const { service_location, ...jobRest } = ij.jobs;
    let addr = null;
    if (show && hasServiceAddress(service_location)) {
      addr = {};
      for (const k of PUBLIC_ADDRESS_FIELDS) {
        const v = clean(service_location[k]);
        if (v) addr[k] = v;
      }
    }
    return { ...ij, jobs: addr ? { ...jobRest, service_location: addr } : jobRest };
  });
  return { ...invoice, invoice_jobs, has_service_address: has };
}

/** True when two locations are the same after normalizing (used to skip no-op writes). */
export function sameServiceLocation(a, b) {
  return JSON.stringify(normalizeServiceLocation(a)) === JSON.stringify(normalizeServiceLocation(b));
}

/**
 * Patch fragment for a job edit: `{ service_location }` only when it really changed, else `{}`.
 * A series edit (All/Future) applies its patch to every sibling, so an unchanged location must
 * be left out or a price edit would overwrite each sibling's own location.
 */
export function serviceLocationPatch(next, current) {
  return sameServiceLocation(next, current) ? {} : { service_location: normalizeServiceLocation(next) };
}

const contactPair = (loc) => ({ contact_name: clean(loc?.contact_name), contact_phone: clean(loc?.contact_phone) });
const hasContact = (loc) => !!(clean(loc?.contact_name) || clean(loc?.contact_phone));

/**
 * The on-site contact to carry when the picker's choice changes.
 *   - Choosing a saved place that has a contact takes its name + phone as a pair.
 *   - Otherwise a contact that came from the place being left (it still equals that saved
 *     place's contact) is dropped; one the user typed themselves is kept.
 * `current` = the job's current location/contact, `prevSaved` = the saved place the picker was
 * on (or null), `nextSaved` = the saved place being chosen (or null for client address/custom).
 */
export function contactAfterPick(current, prevSaved, nextSaved) {
  if (nextSaved && hasContact(nextSaved)) return contactPair(nextSaved);
  const cur = contactPair(current);
  if (prevSaved && hasContact(prevSaved)) {
    const prev = contactPair(prevSaved);
    if (cur.contact_name === prev.contact_name && cur.contact_phone === prev.contact_phone) {
      return { contact_name: '', contact_phone: '' };
    }
  }
  return cur;
}
