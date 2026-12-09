// Browser-side companion to serviceLocation.js: stores a location's on-site contact phone as
// E.164 (+16475550100) like every other phone in the app. Kept out of serviceLocation.js on
// purpose: that file is also imported by the Vercel functions (api/sync/gcal.js,
// api/reminders), which use their own api/_lib/phone.js mirror and must not pull in phone.ts.
import { normalizePhone } from './phone';

/** Copy of the location with contact_phone normalized (free-form odd entries are kept as typed). */
export function normalizeLocationPhone(loc) {
  if (!loc || typeof loc !== 'object' || !loc.contact_phone) return loc;
  const phone = normalizePhone(loc.contact_phone);
  const { contact_phone: _drop, ...rest } = loc;
  return phone ? { ...rest, contact_phone: phone } : rest;
}
