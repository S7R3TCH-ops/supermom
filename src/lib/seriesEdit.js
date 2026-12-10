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
const typeOf = (job) => job.pricing_type || 'Flat';
const cleanCosts = (costs) => (costs ?? [])
  .filter(c => num(c?.amount) > 0)
  .map(c => ({ amount: num(c.amount), description: c.description || '' }));
const sameCost = (a) => (b) => a.amount === b.amount && a.description === b.description;

/** Items of `a` not in `b`, counting repeats. */
const minus = (a, b) => {
  const rest = [...b];
  return a.filter(x => {
    const at = rest.findIndex(sameCost(x));
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
};

/**
 * The same extra-cost edit, applied to another visit's own list:
 *   removed -> taken off visits that have it (never below the count left here, so a retry is safe); added -> added (once, so a retry is safe);
 *   new amount or new name on an existing cost -> changed only on visits that have the old one.
 */
function applyCostEdit(own, opened, edited) {
  const added = minus(edited, opened);
  const out = cleanCosts(own);
  for (const old of minus(opened, edited)) {
    const byName = added.findIndex(a => a.description === old.description);
    const pair = byName >= 0 ? byName : added.findIndex(a => a.amount === old.amount);
    const replacement = pair >= 0 ? added.splice(pair, 1) : [];
    const at = out.findIndex(sameCost(old));
    const count = (list) => list.filter(sameCost(old)).length;
    if (count(out) > count(edited)) out.splice(at, 1, ...replacement);
  }
  return [...out, ...added.filter(a => !out.some(sameCost(a)))];
}

/**
 * Compares the edit form with how it looked when it was opened.
 * Returns { patch, money }: `patch` for updateJob, `money` (or null) for seriesMoneyPatch.
 * worker_paid and scheduled_date are in `patch` only when changed; updateJob applies them to the edited visit only.
 */
export function buildSeriesChanges(opened, form) {
  const patch = {};
  if (form.scheduled_date !== opened.scheduled_date) patch.scheduled_date = form.scheduled_date;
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
  // A rate only means something with its type ($/hr or flat fee). Switching the type switches every
  // visit; a new rate alone is only for visits already priced that way.
  if (form.pricing_type !== opened.pricing_type) money.pricing_type = form.pricing_type;
  if (money.pricing_type || num(form.rate) !== num(opened.rate)) {
    money.rate = num(form.rate);
    money.rateType = form.pricing_type;
  }
  if (num(form.estimated_hours) !== num(opened.estimated_hours)) money.hours = num(form.estimated_hours);
  const costs = { opened: cleanCosts(opened.additional_costs_json), edited: cleanCosts(form.additional_costs_json) };
  if (JSON.stringify(costs.opened) !== JSON.stringify(costs.edited)) money.costs = costs;
  if (!!form.tax_enabled !== !!opened.tax_enabled) money.taxEnabled = !!form.tax_enabled;

  return { patch, money: Object.keys(money).length ? money : null };
}

/** Money columns for one visit: its own values, with only the changed inputs replaced. */
export function seriesMoneyPatch(visit, money, business, isEdited) {
  const takesRate = 'rate' in money && (money.pricing_type || typeOf(visit) === money.rateType);
  const own = visit.additional_costs_json;
  const full = buildFinancialPatch({
    pricing_type: money.pricing_type ?? typeOf(visit),
    rate: takesRate ? money.rate : draftRateForJob(visit, business),
    hours: money.hours ?? visit.estimated_hours,
    additionalCosts: !money.costs ? own
      : isEdited ? money.costs.edited
        : applyCostEdit(own, money.costs.opened, money.costs.edited),
    taxEnabled: money.taxEnabled ?? visit.tax_enabled ?? business?.tax_enabled,
  }, business);
  // NULL means "follow the business setting"; only an actual tax change may pin it.
  if (!('taxEnabled' in money)) delete full.tax_enabled;
  return full;
}
