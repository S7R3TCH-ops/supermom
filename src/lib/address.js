// Street line with an optional unit / apt (clients.unit_number, v0.13.122).
// Plain JS so the invoice PDF/email in api/ share it with the browser.

/** "4-123 Main St" for a short unit ("4", "2B"); "Suite 200, 123 Main St" for longer text. */
export function streetLine(street, unit) {
  const s = String(street ?? '').trim();
  const u = String(unit ?? '').trim();
  if (!u) return s;
  if (!s) return u;
  return /^[A-Za-z0-9]{1,5}$/.test(u) ? `${u}-${s}` : `${u}, ${s}`;
}
