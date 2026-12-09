import { describe, it, expect } from 'vitest';
import { computeMileageStats } from './financeMileage';

const mkCompleted = (id, { workers = [], owner_attending = null, toKm = 10, homeKm = 5 } = {}) => ({
  id,
  client_name: `Client ${id}`,
  workers,
  worker_id: workers[0]?.worker_id ?? null,
  owner_attending,
  raw: {
    scheduled_date: '2026-12-01',
    service_name: 'Service',
    distance_to_km: toKm,
    distance_home_km: homeKm,
    owner_attending,
  },
});

describe('computeMileageStats — owner_attending mileage rule', () => {
  it('excludes helper-only jobs with explicit owner_attending: false, keeps NULL/true/unassigned', () => {
    const legacyNullWithWorker = mkCompleted('legacy', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: null,
      toKm: 10,
      homeKm: 5,
    });
    const explicitHelperOnly = mkCompleted('helper-only', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: false,
      toKm: 20,
      homeKm: 20,
    });
    const jointJob = mkCompleted('joint', {
      workers: [{ worker_id: 'w1', name: 'Helper A' }],
      owner_attending: true,
      toKm: 8,
      homeKm: 2,
    });
    const unassignedFalse = mkCompleted('unassigned-false', {
      workers: [],
      owner_attending: false,
      toKm: 6,
      homeKm: 4,
    });
    const noKmData = mkCompleted('no-km', {
      workers: [],
      owner_attending: null,
      toKm: null,
      homeKm: null,
    });

    const stats = computeMileageStats(
      [legacyNullWithWorker, explicitHelperOnly, jointJob, unassignedFalse, noKmData],
      0.70
    );

    expect(stats.rows.map(r => r.client)).toEqual([
      'Client legacy',
      'Client joint',
      'Client unassigned-false',
    ]);
    // 15 + 10 + 10 = 35 km
    expect(stats.totalKm).toBe(35);
    expect(stats.deductible).toBeCloseTo(24.5, 5);
  });
});
