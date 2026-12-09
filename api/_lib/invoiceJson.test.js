import { describe, it, expect, vi, beforeEach } from 'vitest';

// Stub of the Supabase queries GET /api/invoice?format=json makes. It honours the selected
// column list, so a column the handler (or decorateInvoiceWithBalances) never selects can
// never appear in a row, the same as PostgREST.
let tables;
const pick = (row, cols) => {
  if (!cols || cols.trim() === '*') return row;
  const wanted = cols.split(',').map(c => c.trim());
  return Object.fromEntries(Object.entries(row).filter(([k]) => wanted.includes(k)));
};
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: (name) => {
      let cols = '*';
      const rows = () => (tables[name] || []);
      const b = {
        select: (c) => { cols = c; return b; },
        eq: () => b, or: () => b, in: () => b, is: () => b, order: () => b,
        single: () => Promise.resolve({ data: rows()[0] ?? null, error: rows()[0] ? null : { message: 'none' } }),
        then: (ok, err) => Promise.resolve({ data: rows().map(r => pick(r, cols)), error: null }).then(ok, err),
      };
      return b;
    },
  }),
}));

process.env.VITE_SUPABASE_URL = 'http://x';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';

const { default: handler } = await import('../invoice.ts');

const BIZ = 'biz-1';
const SECRET_LABEL = 'ZZ-PRIVATE-LABEL';
const SECRET_NAME = 'ZZ-Contact-Name';
const SECRET_PHONE = '+15555550142';
const loc = (street) => ({ label: SECRET_LABEL, street, city: 'Acton', province: 'ON', postal_code: 'L7J 1A1', contact_name: SECRET_NAME, contact_phone: SECRET_PHONE, id: 'saved-9' });
const jobRow = (id, date, street) => ({
  id, business_id: BIZ, client_id: 'c1', scheduled_date: date, service_name: 'Clean', pricing_type: 'Flat',
  flat_rate: 100, subtotal: 100, tax_enabled: false, hst_amount: 0, job_status: 'Completed', deleted_at: null,
  service_location: street ? loc(street) : null,
});

const read = async () => {
  const out = {};
  const res = { setHeader() {}, status: (c) => ((out.code = c), res), json: (b) => ((out.body = b), res) };
  await handler({ method: 'GET', query: { id: 'inv-1', format: 'json' } }, res);
  return out;
};

beforeEach(() => {
  const jobs = [jobRow('j1', '2026-11-03', '1 Oak Ave'), jobRow('j2', '2026-11-10', '9 Elm St'), jobRow('j3', '2026-11-17', null)];
  tables = {
    invoices: [{
      id: 'inv-1', business_id: BIZ, client_id: 'c1', kind: 'period', show_service_address: false,
      businesses: { id: BIZ, name: 'Biz', tax_enabled: false, hst_rate: 0.13 },
      clients: { id: 'c1', first_name: 'Ann', last_name: 'Rae' },
      invoice_jobs: jobs.map(j => ({ job_id: j.id, jobs: j })),
    }],
    jobs,
    payments: [],
    client_credits: [],
  };
});

describe('GET /api/invoice?format=json (public) redacts service locations', () => {
  it('tick off: no service_location anywhere, no contact/label text, owner still told an address exists', async () => {
    const { code, body } = await read();
    expect(code).toBe(200);
    const text = JSON.stringify(body);
    for (const secret of [SECRET_LABEL, SECRET_NAME, '5555550142', 'saved-9', 'Oak Ave', 'Elm St', 'contact_']) expect(text).not.toContain(secret);
    expect(body.invoice_jobs.every(ij => !('service_location' in ij.jobs))).toBe(true);
    expect(body.has_service_address).toBe(true);
    expect(body.invoice_jobs).toHaveLength(3);
  });

  it('tick on: address fields only for each job; never contact, label or id', async () => {
    tables.invoices[0].show_service_address = true;
    const { body } = await read();
    const text = JSON.stringify(body);
    for (const secret of [SECRET_LABEL, SECRET_NAME, '5555550142', 'saved-9', 'contact_', '"label"']) expect(text).not.toContain(secret);
    expect(body.invoice_jobs[0].jobs.service_location).toEqual({ street: '1 Oak Ave', city: 'Acton', province: 'ON', postal_code: 'L7J 1A1' });
    expect(body.invoice_jobs[1].jobs.service_location.street).toBe('9 Elm St');
    expect('service_location' in body.invoice_jobs[2].jobs).toBe(false);
    expect(body.has_service_address).toBe(true);
  });

  it('no job with an address: has_service_address is false', async () => {
    tables.invoices[0].invoice_jobs = [{ job_id: 'j3', jobs: jobRow('j3', '2026-11-17', null) }];
    const { body } = await read();
    expect(body.has_service_address).toBe(false);
  });
});
