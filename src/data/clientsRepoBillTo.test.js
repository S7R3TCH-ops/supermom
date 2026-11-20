import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFakeSupabase } from './fakeSupabase.testutil';

let fake;
vi.mock('../lib/supabase', () => ({
  get supabase() { return fake.supabase; },
  authHeaders: async () => ({}),
}));
vi.mock('./currentBusiness', () => ({ getCurrentBusinessId: async () => 'biz-1' }));
vi.mock('./ai', () => ({ summarizeCarriedNote: async () => '' }));

const { normalizeCompanyFields, createClient, updateClient, hardDeleteClient } = await import('./clientsRepo');

describe('normalizeCompanyFields', () => {
  it('copies company_name into a blank first_name so the NOT NULL insert cannot fail', () => {
    expect(normalizeCompanyFields({ company_name: ' Acme Ltd ', first_name: '' })).toMatchObject({ company_name: 'Acme Ltd', first_name: 'Acme Ltd' });
    expect(normalizeCompanyFields({ company_name: 'Acme Ltd', first_name: '   ' }).first_name).toBe('Acme Ltd');
    expect(normalizeCompanyFields({ company_name: 'Acme Ltd' }).first_name).toBe('Acme Ltd');
  });
  it('keeps a real contact name', () => {
    expect(normalizeCompanyFields({ company_name: 'Acme Ltd', first_name: 'Sam' }).first_name).toBe('Sam');
  });
  it('stores a blank company_name as NULL and leaves non-company payloads alone', () => {
    expect(normalizeCompanyFields({ company_name: '  ', first_name: 'Jane' })).toMatchObject({ company_name: null, first_name: 'Jane' });
    const plain = { first_name: 'Jane' };
    expect(normalizeCompanyFields(plain)).toBe(plain);
  });
});

describe('createClient / updateClient', () => {
  beforeEach(() => { fake = createFakeSupabase({ clients: [] }); });
  it('creates a company with a blank contact name', async () => {
    const row = await createClient({ company_name: 'Acme Ltd', first_name: '', email: 'billing@example.test' });
    expect(row).toMatchObject({ company_name: 'Acme Ltd', first_name: 'Acme Ltd', business_id: 'biz-1' });
  });
  it('update applies the same fallback', async () => {
    fake = createFakeSupabase({ clients: [{ id: 'c1', business_id: 'biz-1', first_name: 'Jane' }] });
    const row = await updateClient('c1', { company_name: 'Acme Ltd', first_name: '' });
    expect(row.first_name).toBe('Acme Ltd');
  });
});

describe('hardDeleteClient guards', () => {
  it('blocks deleting a company that jobs are billed to, writing nothing', async () => {
    fake = createFakeSupabase({
      clients: [{ id: 'co', business_id: 'biz-1' }, { id: 'svc1', business_id: 'biz-1' }],
      jobs: [{ id: 'j1', business_id: 'biz-1', client_id: 'svc1', bill_to_client_id: 'co' }],
    });
    await expect(hardDeleteClient('co')).rejects.toThrow(/billed to them/);
    expect(fake.writes).toHaveLength(0);
  });

  it('B2: blocks deleting a company that a recurring-series template defaults to, writing nothing', async () => {
    fake = createFakeSupabase({
      clients: [{ id: 'co', business_id: 'biz-1' }],
      job_templates: [{ id: 't1', business_id: 'biz-1', client_id: 'svc1', bill_to_client_id: 'co' }],
    });
    await expect(hardDeleteClient('co')).rejects.toThrow(/billed to them/);
    expect(fake.writes).toHaveLength(0);
  });

  it('blocks deleting a client that has period invoices', async () => {
    fake = createFakeSupabase({
      clients: [{ id: 'co', business_id: 'biz-1' }],
      invoices: [{ id: 'p1', business_id: 'biz-1', client_id: 'co', kind: 'period', status: 'Draft' }],
    });
    await expect(hardDeleteClient('co')).rejects.toThrow(/period invoices/);
    expect(fake.writes).toHaveLength(0);
  });

  it("blocks deleting a service client whose jobs are on a company's live period invoice", async () => {
    fake = createFakeSupabase({
      clients: [{ id: 'k', business_id: 'biz-1' }],
      jobs: [{ id: 'j1', business_id: 'biz-1', client_id: 'k', bill_to_client_id: 'co' }],
      invoices: [{ id: 'p1', business_id: 'biz-1', client_id: 'co', kind: 'period', status: 'Draft' }],
      invoice_jobs: [{ id: 'l1', business_id: 'biz-1', invoice_id: 'p1', job_id: 'j1' }],
    });
    await expect(hardDeleteClient('k')).rejects.toThrow(/company's invoice/);
    expect(fake.writes).toHaveLength(0);
  });

  it('still deletes an ordinary client with no bill-to links', async () => {
    fake = createFakeSupabase({
      clients: [{ id: 'k', business_id: 'biz-1' }],
      jobs: [{ id: 'j1', business_id: 'biz-1', client_id: 'k', bill_to_client_id: null }],
    });
    await hardDeleteClient('k');
    expect(fake.db.clients).toHaveLength(0);
    expect(fake.db.jobs).toHaveLength(0);
  });
});
