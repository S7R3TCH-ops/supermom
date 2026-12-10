import { countsForOwnerMileage } from './jobOwner';

// Compute owner mileage stats for completed jobs in the selected period.
// Excludes a job ONLY when someone is assigned AND owner_attending === false
// explicitly (legacy NULL rows keep counting so historical totals don't shift).
export function computeMileageStats(completedJobs, craRate = 0.70) {
  const rows = (completedJobs || [])
    .filter(j => countsForOwnerMileage(j) && (j.raw?.distance_to_km != null || j.raw?.distance_home_km != null))
    .map(j => ({
      date: j.raw?.scheduled_date || '',
      client: j.client_name || '',
      service: j.raw?.service_name || '',
      to_km: Number(j.raw?.distance_to_km || 0),
      home_km: Number(j.raw?.distance_home_km || 0),
    }));
  const totalKm = rows.reduce((s, r) => s + r.to_km + r.home_km, 0);
  return { rows, totalKm, deductible: totalKm * craRate };
}
