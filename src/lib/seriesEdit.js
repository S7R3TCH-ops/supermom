// What a recurring-job edit saved for "Future" or "All" may write on the OTHER visits.
//
// Rule: only what the user actually changed in the form. Every other field keeps each
// visit's own value, and money totals are worked out again per visit (a visit with its own
// extra cost keeps it when the series rate changes).

import { buildFinancialPatch, draftRateForJob } from './jobDraftPolicy';
import { ownerAttendingValueForSave } from './jobOwner';
import { serviceLocationPatch } from './serviceLocation';
import { normalizeLocationPhone } from './serviceLocationPhone';

const num = (v) => Number(v) || 0;
const pay = (v) => (v === '' || v == null ? null : Number(v));
const costsKey = (costs) => JSON.stringify(
  (costs ?? []).filter(c => num(c?.amount) > 0).map(c => [num(c.amount), c.description || '']),
);

/**
 * Compares the edit form with how it looked when it was opened.
 * Returns { patch, money }: `patch` for updateJob, `money` (or null) for seriesMoneyPatch.
 * worker_paid is in `patch` only when ticked/unticked; updateJob applies it to the edited visit only.
 */
export function buildSeriesChanges(opened, form) {
  const patch = {};
  if ((form.scheduled_time || '').slice(0, 5) !== (opened.scheduled_time || '').slice(0, 5)) {
    patch.scheduled_time = form.scheduled_time;
  }
  if (form.service_name !== opened.service_name || form.service_id !== opened.service_id) {
    patch.service_name = form.service_name;
    patch.service_id = form.service_id;
  }
  if ((form.job_notes || '') !== (opened.job_notes || '')) patch.job_notes = form.job_notes || null;
  Object.assign(patch, serviceLocationPatch(
    normalizeLocationPhone(form.service_location), normalizeLocationPhone(opened.service_location),
  ));

  const workerId = form.worker_id || null;
  if (workerId !== (opened.worker_id || null)) {
    patch.worker_id = workerId;
    patch.worker_pay = workerId ? pay(form.worker_pay) : null;
  } else if (workerId && pay(form.worker_pay) !== pay(opened.worker_pay)) {
    patch.worker_pay = pay(form.worker_pay);
  }
  if ('worker_id' in patch || form.owner_attending !== opened.owner_attending) {
    patch.owner_attending = ownerAttendingValueForSave(!!workerId, form.owner_attending);
  }
  if (!!form.worker_paid !== !!opened.worker_paid) patch.worker_paid = !!form.worker_paid;

  const ctx = {};
  if (form.payment_method !== opened.payment_method) ctx.payment_method = form.payment_method;
  if ((form.recurrence || null) !== (opened.recurrence || null)) ctx.recurrence_rule = form.recurrence || null;
  if (Object.keys(ctx).length) patch.ai_context = ctx;

  const money = {};
  // The rate only means something together with its type ($/hr or flat fee), so they travel as a pair.
  if (form.pricing_type !== opened.pricing_type || num(form.rate) !== num(opened.rate)) {
    money.pricing_type = form.pricing_type;
    money.rate = num(form.rate);
  }
  if (num(form.estimated_hours) !== num(opened.estimated_hours)) money.hours = num(form.estimated_hours);
  if (costsKey(form.additional_costs_json) !== costsKey(opened.additional_costs_json)) {
    money.additionalCosts = form.additional_costs_json;
  }
  if (!!form.tax_enabled !== !!opened.tax_enabled) money.taxEnabled = !!form.tax_enabled;

  return { patch, money: Object.keys(money).length ? money : null };
}

/** Money columns for one visit: its own values, with only the changed inputs replaced. */
export function seriesMoneyPatch(visit, money, business) {
  const full = buildFinancialPatch({
    pricing_type: money.pricing_type ?? visit.pricing_type,
    rate: money.rate ?? draftRateForJob(visit, business),
    hours: money.hours ?? visit.estimated_hours,
    additionalCosts: money.additionalCosts ?? visit.additional_costs_json,
    taxEnabled: money.taxEnabled ?? visit.tax_enabled ?? business?.tax_enabled,
  }, business);
  // NULL means "follow the business setting"; only an actual tax change may pin it.
  if (!('taxEnabled' in money)) delete full.tax_enabled;
  return full;
}
