import { getWorkerLabel } from '../../lib/labels';
import { hasAssignedWorker, ownerAttends } from '../../lib/jobOwner';

// Shared subtle text line for assigned helpers/wingmoms on job cards & lists.
// Format: "🌟 Wingmom: <name>[ + you] · Paid | Not paid yet | Pay not set"
// Never shows dollar pay amounts; plain text (no pill badge) so it stays
// visually distinct from the client's PAID/UNPAID status pill.
export default function WorkerStatusLine({ job, business, T, onSolid = false, color, style }) {
  if (!hasAssignedWorker(job)) return null;

  const workers = Array.isArray(job?.workers) && job.workers.length > 0
    ? job.workers
    : (Array.isArray(job?.raw?.workers) ? job.raw.workers : []);
  const primary = workers[0] || null;

  const names = workers.length > 0
    ? workers.map(w => w?.name).filter(Boolean).join(', ')
    : (job?.worker_name || job?.raw?.worker_name || '');
  if (!names) return null;

  const personType = primary?.person_type ?? job?.assignee_type ?? job?.raw?.assignee_type ?? null;
  const label = getWorkerLabel(business, personType);
  const withOwner = ownerAttends(job) ? ' + you' : '';

  let payStatus;
  if (workers.length > 1) {
    const allPaid = workers.every(w => Boolean(w?.paid));
    const anyWithPay = workers.some(w => w?.pay != null && Number(w.pay) > 0);
    payStatus = allPaid ? 'Paid' : anyWithPay ? 'Not paid yet' : 'Pay not set';
  } else {
    const paid = Boolean(primary?.paid ?? job?.worker_paid ?? job?.raw?.worker_paid);
    const pay = primary?.pay ?? job?.worker_pay ?? job?.raw?.worker_pay ?? null;
    payStatus = paid
      ? 'Paid'
      : (pay != null && Number(pay) > 0 ? 'Not paid yet' : 'Pay not set');
  }

  return (
    <div style={{
      fontFamily: T.font,
      fontSize: 10.5,
      fontWeight: 500,
      lineHeight: 1.35,
      color: color ?? (onSolid ? 'rgba(255,255,255,0.88)' : T.inkMuted),
      marginTop: 2,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      ...style,
    }}>
      {label}: {names}{withOwner} · {payStatus}
    </div>
  );
}
