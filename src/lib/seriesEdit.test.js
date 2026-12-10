import { describe, it, expect } from 'vitest';
import { buildSeriesChanges, seriesMoneyPatch } from './seriesEdit';
import { draftRateForJob } from './jobDraftPolicy';

const opened = {
  scheduled_date: '2026-12-01', scheduled_time: '09:00', service_name: 'Clean', service_id: 's1',
  pricing_type: 'Hourly', estimated_hours: '2', rate: '60', payment_method: 'Cash', recurrence: 'Weekly',
  job_notes: 'Side door', service_location: null, additional_costs_json: [{ amount: 10, description: 'Bags' }],
  worker_id: 'w1', worker_pay: '40', worker_paid: false, owner_attending: false, tax_enabled: false,
};
const edit = (extra) => buildSeriesChanges(opened, { ...opened, ...extra });

describe('buildSeriesChanges', () => {
  it('nothing changed = nothing to write', () => {
    expect(edit({})).toEqual({ patch: {}, money: null });
  });
  it('the same values typed differently are not a change', () => {
    expect(edit({ estimated_hours: '2.00', rate: '60.0', worker_pay: '40.00', scheduled_time: '09:00:00', additional_costs_json: [{ amount: '10', description: 'Bags' }, { amount: '', description: '' }] }))
      .toEqual({ patch: {}, money: null });
  });
  it('a time change sends only the time', () => {
    expect(edit({ scheduled_time: '10:30' })).toEqual({ patch: { scheduled_time: '10:30' }, money: null });
  });
  it('a rate change carries its pricing type, and nothing else', () => {
    expect(edit({ rate: '70' })).toEqual({ patch: {}, money: { pricing_type: 'Hourly', rate: 70 } });
  });
  it('clearing the extra costs is a change', () => {
    expect(edit({ additional_costs_json: [] }).money).toEqual({ additionalCosts: [] });
  });
  it('tells a new helper, a pay change, a paid tick and a removal apart', () => {
    expect(edit({ worker_id: 'w2', worker_pay: '50' }).patch).toEqual({ worker_id: 'w2', worker_pay: 50, owner_attending: false });
    expect(edit({ worker_pay: '45' }).patch).toEqual({ worker_pay: 45 });
    expect(edit({ worker_paid: true }).patch).toEqual({ worker_paid: true });
    expect(edit({ worker_id: null, worker_pay: '' }).patch).toEqual({ worker_id: null, worker_pay: null, owner_attending: null });
    expect(edit({ owner_attending: true }).patch).toEqual({ owner_attending: true });
  });
  it('sends only the changed ai_context keys', () => {
    expect(edit({ payment_method: 'e-Transfer' }).patch).toEqual({ ai_context: { payment_method: 'e-Transfer' } });
  });
  it('a cleared note is sent as null', () => {
    expect(edit({ job_notes: '' }).patch).toEqual({ job_notes: null });
  });
});

describe('seriesMoneyPatch', () => {
  const biz = { tax_enabled: true, hst_rate: 13, hourly_rate: 60 };
  const visit = { pricing_type: 'Hourly', flat_rate: 60, estimated_hours: 3, additional_costs_json: [{ amount: 25, description: 'Dump fee' }], tax_enabled: false };

  it('new rate, own hours and own extra cost, own total', () => {
    expect(seriesMoneyPatch(visit, { pricing_type: 'Hourly', rate: 70 }, biz)).toMatchObject({
      flat_rate: 70, estimated_hours: 3, subtotal: 210, total_amount: 235, additional_cost: 25,
      additional_costs_json: [{ amount: 25, description: 'Dump fee' }],
    });
  });
  it('new hours keep the visit\'s own custom rate', () => {
    expect(seriesMoneyPatch({ ...visit, flat_rate: 90 }, { hours: 2 }, biz)).toMatchObject({ flat_rate: 90, estimated_hours: 2, subtotal: 180, total_amount: 205 });
  });
  it('keeps "follow the business" tax unless tax itself changed', () => {
    const inherit = { ...visit, tax_enabled: null, additional_costs_json: [] };
    const p = seriesMoneyPatch(inherit, { hours: 1 }, biz);
    expect('tax_enabled' in p).toBe(false);
    expect(p.hst_amount).toBeGreaterThan(0);
    expect(seriesMoneyPatch(inherit, { taxEnabled: false }, biz)).toMatchObject({ tax_enabled: false, hst_amount: 0 });
  });
});

describe('draftRateForJob', () => {
  it('reads flat_rate, with the legacy fallbacks', () => {
    expect(draftRateForJob({ pricing_type: 'Hourly', flat_rate: 55 })).toBe(55);
    expect(draftRateForJob({ pricing_type: 'Hourly', flat_rate: null, subtotal: 120, estimated_hours: 2 })).toBe(60);
    expect(draftRateForJob({ pricing_type: 'Hourly' }, { hourly_rate: 65 })).toBe(65);
    expect(draftRateForJob({ pricing_type: 'Flat', flat_rate: null, total_amount: 80 })).toBe(80);
  });
});
