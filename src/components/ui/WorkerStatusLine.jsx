import { getWorkerLabel } from '../../lib/labels';
import { hasAssignedWorker, ownerAttends } from '../../lib/jobOwner';

function payStatus(workers) {
  if (workers.every(w => w.paid)) return 'Paid';
  return workers.some(w => Number(w.pay) > 0) ? 'Not paid yet' : 'Pay not set';
}

// The one line naming a job's helper on cards and lists:
// "🌟 Wingmom: <name> + you · Not paid yet". Never an amount, and plain text (no pill) so it
// can't be mistaken for the client's PAID / UNPAID pill.
export default function WorkerStatusLine({ job, business, T, color = T.inkSub, style }) {
  if (!hasAssignedWorker(job)) return null;
  const { workers } = job;
  return (
    <div style={{
      fontFamily: T.font, fontSize: 10.5, fontWeight: 500, lineHeight: 1.35, color, marginTop: 2,
      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      ...style,
    }}>
      {getWorkerLabel(business, workers[0].person_type)}: {workers.map(w => w.name || 'Unknown').join(', ')}
      {ownerAttends(job) ? ' + you' : ''} · {payStatus(workers)}
    </div>
  );
}
